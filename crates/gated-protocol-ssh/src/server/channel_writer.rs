use std::time::Duration;

use bytes::Bytes;
use russh::ChannelId;
use russh::server::Handle;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use super::session_handle::StreamAbortHandle;

/// Maximum time to let queued client-bound output (`Data`, `ExitStatus`,
/// `Close`, `Disconnect`) drain into `russh`'s handle queue after
/// `ServerSession` drops.
const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_secs(3);

/// Maximum time after `Disconnect` is handed to `russh` to let the client
/// flush/close cleanly before forcibly aborting the underlying stream.
const DEFAULT_DISCONNECT_GRACE: Duration = Duration::from_secs(2);

pub(crate) struct ChannelWriterShutdown {
    pub(crate) stream_abort: StreamAbortHandle,
    pub(crate) protocol_done_rx: watch::Receiver<bool>,
}

#[derive(Debug)]
enum ChannelWriteOperation {
    Data(Handle, ChannelId, Bytes),
    ExtendedData(Handle, ChannelId, u32, Bytes),
    Eof(Handle, ChannelId),
    Close(Handle, ChannelId),
    ExitStatus(Handle, ChannelId, u32),
    ExitSignal {
        handle: Handle,
        channel: ChannelId,
        signal_name: russh::Sig,
        core_dumped: bool,
        error_message: String,
        lang_tag: String,
    },
    ChannelSuccess(Handle, ChannelId),
    ChannelFailure(Handle, ChannelId),
    Disconnect(Handle, russh::Disconnect, String),
}

/// Sequences outbound channel/session operations in a background task so the
/// main [`super::ServerSession`] loop never awaits on `russh::server::Handle`
/// (which would deadlock against `russh::server::Session::run` when the
/// bounded handle queue is full).
///
/// On drop, unless [`Self::abort_now`] was called or the transport is already
/// aborted, queued items (including an in-order `Disconnect`) are allowed to
/// drain within a bounded deadline; if draining stalls or the peer fails to
/// close after `Disconnect`, the underlying [`StreamAbortHandle`] is fired.
pub struct ChannelWriter {
    tx: Option<mpsc::UnboundedSender<ChannelWriteOperation>>,
    task: Option<JoinHandle<()>>,
    shutdown: Option<ChannelWriterShutdown>,
    abort_immediately: bool,
    abort_stream_after_drain: bool,
    drain_timeout: Duration,
    disconnect_grace: Duration,
}

impl ChannelWriter {
    pub(crate) fn new(shutdown: Option<ChannelWriterShutdown>) -> Self {
        Self::with_timeouts(shutdown, DEFAULT_DRAIN_TIMEOUT, DEFAULT_DISCONNECT_GRACE)
    }

    pub(crate) fn with_timeouts(
        shutdown: Option<ChannelWriterShutdown>,
        drain_timeout: Duration,
        disconnect_grace: Duration,
    ) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<ChannelWriteOperation>();
        let task = tokio::spawn(async move {
            while let Some(operation) = rx.recv().await {
                let done = match operation {
                    ChannelWriteOperation::Data(handle, channel, data) => {
                        handle.data(channel, data).await.is_err()
                    }
                    ChannelWriteOperation::ExtendedData(handle, channel, ext, data) => {
                        handle.extended_data(channel, ext, data).await.is_err()
                    }
                    ChannelWriteOperation::Eof(handle, channel) => {
                        handle.eof(channel).await.is_err()
                    }
                    ChannelWriteOperation::Close(handle, channel) => {
                        handle.close(channel).await.is_err()
                    }
                    ChannelWriteOperation::ExitStatus(handle, channel, code) => {
                        handle.exit_status_request(channel, code).await.is_err()
                    }
                    ChannelWriteOperation::ExitSignal {
                        handle,
                        channel,
                        signal_name,
                        core_dumped,
                        error_message,
                        lang_tag,
                    } => handle
                        .exit_signal_request(
                            channel,
                            signal_name,
                            core_dumped,
                            error_message,
                            lang_tag,
                        )
                        .await
                        .is_err(),
                    ChannelWriteOperation::ChannelSuccess(handle, channel) => {
                        handle.channel_success(channel).await.is_err()
                    }
                    ChannelWriteOperation::ChannelFailure(handle, channel) => {
                        handle.channel_failure(channel).await.is_err()
                    }
                    ChannelWriteOperation::Disconnect(handle, reason, description) => {
                        let _ = handle.disconnect(reason, description, String::new()).await;
                        true
                    }
                };
                if done {
                    break;
                }
            }
        });
        ChannelWriter {
            tx: Some(tx),
            task: Some(task),
            shutdown,
            abort_immediately: false,
            abort_stream_after_drain: false,
            drain_timeout,
            disconnect_grace,
        }
    }

    fn send(&self, op: ChannelWriteOperation) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(op);
        }
    }

    pub fn write(&self, handle: Handle, channel: ChannelId, data: Bytes) {
        self.send(ChannelWriteOperation::Data(handle, channel, data));
    }

    pub fn write_extended(&self, handle: Handle, channel: ChannelId, ext: u32, data: Bytes) {
        self.send(ChannelWriteOperation::ExtendedData(
            handle, channel, ext, data,
        ));
    }

    pub fn eof(&self, handle: Handle, channel: ChannelId) {
        self.send(ChannelWriteOperation::Eof(handle, channel));
    }

    pub fn close(&self, handle: Handle, channel: ChannelId) {
        self.send(ChannelWriteOperation::Close(handle, channel));
    }

    pub fn exit_status(&self, handle: Handle, channel: ChannelId, code: u32) {
        self.send(ChannelWriteOperation::ExitStatus(handle, channel, code));
    }

    pub fn exit_signal(
        &self,
        handle: Handle,
        channel: ChannelId,
        signal_name: russh::Sig,
        core_dumped: bool,
        error_message: String,
        lang_tag: String,
    ) {
        self.send(ChannelWriteOperation::ExitSignal {
            handle,
            channel,
            signal_name,
            core_dumped,
            error_message,
            lang_tag,
        });
    }

    pub fn channel_success(&self, handle: Handle, channel: ChannelId) {
        self.send(ChannelWriteOperation::ChannelSuccess(handle, channel));
    }

    pub fn channel_failure(&self, handle: Handle, channel: ChannelId) {
        self.send(ChannelWriteOperation::ChannelFailure(handle, channel));
    }

    /// Enqueue `SSH_MSG_DISCONNECT` in strict FIFO order after all previously
    /// queued output / exit-status / channel-close operations, and arm the
    /// post-drain stream abort fallback for vanished clients.
    pub fn disconnect(&mut self, handle: Handle, reason: russh::Disconnect, description: String) {
        self.abort_stream_after_drain = true;
        self.send(ChannelWriteOperation::Disconnect(
            handle,
            reason,
            description,
        ));
    }

    /// Ensure the stream is forcibly aborted after the drain grace period even
    /// if no `russh::server::Handle` was available yet (e.g., admin close
    /// before authentication completes).
    pub fn arm_stream_abort_after_drain(&mut self) {
        self.abort_stream_after_drain = true;
    }

    /// Client is already gone: abort the background writer immediately on drop
    /// without waiting for a drain deadline.
    pub fn abort_now(&mut self) {
        self.abort_immediately = true;
    }
}

impl Drop for ChannelWriter {
    fn drop(&mut self) {
        // Drop the sender so the writer task finishes once all already-queued
        // operations have been pushed to russh.
        self.tx.take();
        let Some(task) = self.task.take() else {
            return;
        };
        if self.abort_immediately
            || self
                .shutdown
                .as_ref()
                .is_some_and(|s| s.stream_abort.is_aborted())
        {
            task.abort();
            return;
        }
        let shutdown = self.shutdown.take();
        let abort_stream_after_drain = self.abort_stream_after_drain;
        let drain_timeout = self.drain_timeout;
        let disconnect_grace = self.disconnect_grace;
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                let abort_handle = task.abort_handle();
                let drained = tokio::time::timeout(drain_timeout, task).await.is_ok();
                if !drained {
                    abort_handle.abort();
                    if let Some(s) = shutdown {
                        s.stream_abort.abort();
                    }
                    return;
                }
                if abort_stream_after_drain
                    && let Some(mut s) = shutdown
                    && !*s.protocol_done_rx.borrow()
                {
                    let _ = tokio::time::timeout(
                        disconnect_grace,
                        s.protocol_done_rx.wait_for(|done| *done),
                    )
                    .await;
                    if !*s.protocol_done_rx.borrow() {
                        s.stream_abort.abort();
                    }
                }
            });
        } else {
            task.abort();
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn drop_aborts_vanished_stream_after_grace_period() {
        let (_protocol_done_tx, protocol_done_rx) = watch::channel(false);
        let stream_abort = StreamAbortHandle::default();
        let mut writer = ChannelWriter::with_timeouts(
            Some(ChannelWriterShutdown {
                stream_abort: stream_abort.clone(),
                protocol_done_rx,
            }),
            Duration::from_millis(50),
            Duration::from_millis(50),
        );
        writer.arm_stream_abort_after_drain();
        drop(writer);

        assert!(!stream_abort.is_aborted());
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(
            stream_abort.is_aborted(),
            "graceful close on a vanished client must fire stream_abort after grace period"
        );
    }

    #[tokio::test]
    async fn drop_skips_stream_abort_when_protocol_finishes_cleanly() {
        let (protocol_done_tx, protocol_done_rx) = watch::channel(false);
        let stream_abort = StreamAbortHandle::default();
        let mut writer = ChannelWriter::with_timeouts(
            Some(ChannelWriterShutdown {
                stream_abort: stream_abort.clone(),
                protocol_done_rx,
            }),
            Duration::from_millis(50),
            Duration::from_millis(100),
        );
        writer.arm_stream_abort_after_drain();
        drop(writer);

        tokio::time::sleep(Duration::from_millis(15)).await;
        let _ = protocol_done_tx.send(true);
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(
            !stream_abort.is_aborted(),
            "clean client close should not trigger forced stream abort"
        );
    }
}
