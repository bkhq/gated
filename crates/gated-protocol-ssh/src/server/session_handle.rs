use std::io::{self, ErrorKind};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use gated_core::SessionHandle;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionHandleCommand {
    Close,
}

#[derive(Default)]
struct StreamAbortInner {
    aborted: AtomicBool,
    read_waker: Mutex<Option<Waker>>,
    write_waker: Mutex<Option<Waker>>,
}

#[derive(Clone, Default)]
pub(crate) struct StreamAbortHandle {
    inner: Arc<StreamAbortInner>,
}

impl StreamAbortHandle {
    pub(crate) fn abort(&self) {
        self.inner.aborted.store(true, Ordering::SeqCst);
        if let Ok(mut w) = self.inner.read_waker.lock()
            && let Some(waker) = w.take()
        {
            waker.wake();
        }
        if let Ok(mut w) = self.inner.write_waker.lock()
            && let Some(waker) = w.take()
        {
            waker.wake();
        }
    }

    pub(crate) fn is_aborted(&self) -> bool {
        self.inner.aborted.load(Ordering::SeqCst)
    }

    fn register_read_waker(&self, waker: &Waker) {
        if let Ok(mut slot) = self.inner.read_waker.lock()
            && !slot.as_ref().is_some_and(|w| w.will_wake(waker))
        {
            *slot = Some(waker.clone());
        }
    }

    fn register_write_waker(&self, waker: &Waker) {
        if let Ok(mut slot) = self.inner.write_waker.lock()
            && !slot.as_ref().is_some_and(|w| w.will_wake(waker))
        {
            *slot = Some(waker.clone());
        }
    }
}

pub(crate) struct AbortableStream<S> {
    inner: S,
    abort: StreamAbortHandle,
}

impl<S> AbortableStream<S> {
    pub(crate) fn new(inner: S) -> (Self, StreamAbortHandle) {
        let abort = StreamAbortHandle::default();
        (
            Self {
                inner,
                abort: abort.clone(),
            },
            abort,
        )
    }
}

fn aborted_err() -> io::Error {
    io::Error::new(ErrorKind::ConnectionAborted, "SSH session terminated")
}

impl<S: AsyncRead + Unpin> AsyncRead for AbortableStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.abort.is_aborted() {
            return Poll::Ready(Err(aborted_err()));
        }
        self.abort.register_read_waker(cx.waker());
        if self.abort.is_aborted() {
            return Poll::Ready(Err(aborted_err()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for AbortableStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.abort.is_aborted() {
            return Poll::Ready(Err(aborted_err()));
        }
        self.abort.register_write_waker(cx.waker());
        if self.abort.is_aborted() {
            return Poll::Ready(Err(aborted_err()));
        }
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.abort.is_aborted() {
            return Poll::Ready(Err(aborted_err()));
        }
        self.abort.register_write_waker(cx.waker());
        if self.abort.is_aborted() {
            return Poll::Ready(Err(aborted_err()));
        }
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.abort.is_aborted() {
            return Poll::Ready(Err(aborted_err()));
        }
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

pub(crate) struct SessionAbortHandles {
    pub(crate) session_task: AbortHandle,
    pub(crate) protocol_task: AbortHandle,
    pub(crate) stream_abort: StreamAbortHandle,
}

impl SessionAbortHandles {
    fn abort_all(self) {
        self.stream_abort.abort();
        self.session_task.abort();
        self.protocol_task.abort();
    }
}

#[derive(Default)]
struct AbortSlotInner {
    terminated: bool,
    handles: Option<SessionAbortHandles>,
}

#[derive(Clone, Default)]
pub(crate) struct SessionAbortSlot {
    inner: Arc<Mutex<AbortSlotInner>>,
}

impl SessionAbortSlot {
    pub(crate) fn install(&self, handles: SessionAbortHandles) {
        let to_abort = {
            let Ok(mut state) = self.inner.lock() else {
                handles.abort_all();
                return;
            };
            if state.terminated {
                Some(handles)
            } else {
                state.handles = Some(handles);
                None
            }
        };
        if let Some(handles) = to_abort {
            handles.abort_all();
        }
    }

    pub(crate) fn terminate(&self) {
        let to_abort = {
            let Ok(mut state) = self.inner.lock() else {
                return;
            };
            state.terminated = true;
            state.handles.take()
        };
        if let Some(handles) = to_abort {
            handles.abort_all();
        }
    }
}

pub struct SSHSessionHandle {
    sender: mpsc::UnboundedSender<SessionHandleCommand>,
    abort_slot: SessionAbortSlot,
}

impl SSHSessionHandle {
    pub(crate) fn new() -> (
        Self,
        mpsc::UnboundedReceiver<SessionHandleCommand>,
        SessionAbortSlot,
    ) {
        let (sender, receiver) = mpsc::unbounded_channel();
        let abort_slot = SessionAbortSlot::default();
        (
            SSHSessionHandle {
                sender,
                abort_slot: abort_slot.clone(),
            },
            receiver,
            abort_slot,
        )
    }
}

impl SessionHandle for SSHSessionHandle {
    fn close(&mut self) {
        let _ = self.sender.send(SessionHandleCommand::Close);
    }

    fn terminate(&mut self) {
        let _ = self.sender.send(SessionHandleCommand::Close);
        self.abort_slot.terminate();
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use tokio::io::AsyncReadExt;

    use super::*;

    #[tokio::test]
    async fn terminate_aborts_tasks_and_wakes_blocked_stream() {
        let (mut handle, mut rx, slot) = SSHSessionHandle::new();
        let (client_io, _server_io) = tokio::io::duplex(64);
        let (mut abortable, stream_abort) = AbortableStream::new(client_io);

        let session_task = tokio::spawn(std::future::pending::<()>());
        let protocol_task = tokio::spawn(std::future::pending::<()>());

        slot.install(SessionAbortHandles {
            session_task: session_task.abort_handle(),
            protocol_task: protocol_task.abort_handle(),
            stream_abort,
        });

        let read_task = tokio::spawn(async move {
            let mut buf = [0u8; 16];
            abortable.read(&mut buf).await
        });

        tokio::task::yield_now().await;
        handle.terminate();

        assert_eq!(rx.recv().await, Some(SessionHandleCommand::Close));
        assert!(session_task.await.is_err());
        assert!(protocol_task.await.is_err());
        let read_res = tokio::time::timeout(std::time::Duration::from_secs(1), read_task)
            .await
            .expect("read should wake on terminate")
            .expect("read task should not panic");
        assert!(
            matches!(read_res, Err(ref e) if e.kind() == ErrorKind::ConnectionAborted),
            "expected ConnectionAborted, got {read_res:?}"
        );
    }
}
