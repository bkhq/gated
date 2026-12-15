//! Durations written the way configuration files spell them: `30m`,
//! `1h 30m`, `7days`. The grammar and the output format are those of the
//! `humantime` crate, which existing configuration files were written with.

use std::fmt;
use std::time::Duration;

const MINUTE: u64 = 60;
const HOUR: u64 = 3_600;
const DAY: u64 = 86_400;
const WEEK: u64 = 604_800;
/// 30.44 days.
const MONTH: u64 = 2_630_016;
/// 365.25 days.
const YEAR: u64 = 31_557_600;
const NANOS_PER_SEC: u64 = 1_000_000_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DurationParseError(String);

impl fmt::Display for DurationParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DurationParseError {}

fn overflow() -> DurationParseError {
    DurationParseError("duration is too large".into())
}

/// Seconds and nanoseconds one `unit` stands for.
fn unit_size(unit: &str) -> Option<(u64, u64)> {
    Some(match unit {
        "nanos" | "nsec" | "ns" => (0, 1),
        "usec" | "us" | "µs" => (0, 1_000),
        "millis" | "msec" | "ms" => (0, 1_000_000),
        "seconds" | "second" | "secs" | "sec" | "s" => (1, 0),
        "minutes" | "minute" | "mins" | "min" | "m" => (MINUTE, 0),
        "hours" | "hour" | "hrs" | "hr" | "h" => (HOUR, 0),
        "days" | "day" | "d" => (DAY, 0),
        "weeks" | "week" | "wks" | "wk" | "w" => (WEEK, 0),
        "months" | "month" | "M" => (MONTH, 0),
        "years" | "year" | "yrs" | "yr" | "y" => (YEAR, 0),
        _ => return None,
    })
}

/// Parses a sequence of `<number><unit>` items, optionally separated by
/// whitespace, and sums them. A bare `0` is accepted.
pub fn parse_duration(input: &str) -> Result<Duration, DurationParseError> {
    let mut rest = input.trim();
    if rest.is_empty() {
        return Err(DurationParseError("duration is empty".into()));
    }

    let mut secs: u64 = 0;
    let mut nanos: u64 = 0;
    while !rest.is_empty() {
        let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        let (number, tail) = rest.split_at(digits);
        if number.is_empty() {
            return Err(DurationParseError(format!("expected a number at {rest:?}")));
        }
        let number: u64 = number.parse().map_err(|_| overflow())?;

        let tail = tail.trim_start();
        let letters = tail.len()
            - tail
                .trim_start_matches(|c: char| c.is_ascii_alphabetic() || c == 'µ')
                .len();
        let (unit, tail) = tail.split_at(letters);
        if unit.is_empty() {
            if number == 0 && tail.is_empty() {
                break;
            }
            return Err(DurationParseError(format!(
                "time unit needed, for example {number}sec or {number}ms"
            )));
        }
        let Some((unit_secs, unit_nanos)) = unit_size(unit) else {
            return Err(DurationParseError(format!("unknown time unit {unit:?}")));
        };
        secs = number
            .checked_mul(unit_secs)
            .and_then(|v| secs.checked_add(v))
            .ok_or_else(overflow)?;
        nanos = number
            .checked_mul(unit_nanos)
            .and_then(|v| nanos.checked_add(v))
            .ok_or_else(overflow)?;
        rest = tail.trim_start();
    }

    let secs = secs
        .checked_add(nanos / NANOS_PER_SEC)
        .ok_or_else(overflow)?;
    Ok(Duration::new(secs, (nanos % NANOS_PER_SEC) as u32))
}

/// Formats a duration so that [`parse_duration`] reads it back: `1h 30m`,
/// `7days`, `0s`.
pub fn format_duration(duration: Duration) -> String {
    let secs = duration.as_secs();
    let nanos = duration.subsec_nanos();
    if secs == 0 && nanos == 0 {
        return "0s".into();
    }

    let year_rest = secs % YEAR;
    let month_rest = year_rest % MONTH;
    let day_rest = month_rest % DAY;

    let mut items = Vec::new();
    let mut plural = |name: &str, value: u64| match value {
        0 => {}
        1 => items.push(format!("1{name}")),
        _ => items.push(format!("{value}{name}s")),
    };
    plural("year", secs / YEAR);
    plural("month", year_rest / MONTH);
    plural("day", month_rest / DAY);

    let mut item = |name: &str, value: u64| {
        if value > 0 {
            items.push(format!("{value}{name}"));
        }
    };
    item("h", day_rest / HOUR);
    item("m", day_rest % HOUR / MINUTE);
    item("s", day_rest % MINUTE);
    item("ms", u64::from(nanos / 1_000_000));
    item("us", u64::from(nanos / 1_000 % 1_000));
    item("ns", u64::from(nanos % 1_000));
    items.join(" ")
}

/// `#[serde(with = "...")]` support for a [`Duration`] stored as text.
pub mod serde {
    use std::time::Duration;

    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(value: &Duration, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&super::format_duration(*value))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Duration, D::Error> {
        let text = String::deserialize(deserializer)?;
        super::parse_duration(&text).map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{format_duration, parse_duration};

    fn secs(text: &str) -> u64 {
        parse_duration(text)
            .map(|d| d.as_secs())
            .unwrap_or(u64::MAX)
    }

    #[test]
    fn parses_the_spellings_configuration_files_use() {
        assert_eq!(secs("5m"), 300);
        assert_eq!(secs("30m"), 1_800);
        assert_eq!(secs("1day"), 86_400);
        assert_eq!(secs("7days"), 604_800);
        assert_eq!(secs("1h 30m"), 5_400);
        assert_eq!(secs("1h30m"), 5_400);
        assert_eq!(secs(" 2 hours 5min 10 sec "), 7_510);
        assert_eq!(secs("1w"), 604_800);
        assert_eq!(secs("1month"), 2_630_016);
        assert_eq!(secs("1M"), 2_630_016);
        assert_eq!(secs("2years"), 63_115_200);
        assert_eq!(secs("0"), 0);
        assert_eq!(secs("0s"), 0);
    }

    #[test]
    fn parses_fractions_of_a_second() {
        assert_eq!(
            parse_duration("1s 500ms"),
            Ok(Duration::new(1, 500_000_000))
        );
        assert_eq!(parse_duration("1500ms"), Ok(Duration::new(1, 500_000_000)));
        assert_eq!(parse_duration("7us 3ns"), Ok(Duration::new(0, 7_003)));
        assert_eq!(parse_duration("2µs"), Ok(Duration::new(0, 2_000)));
    }

    #[test]
    fn rejects_what_is_not_a_duration() {
        for text in [
            "", "  ", "m", "5", "5 5", "5x", "5m!", "-5m", "1.5h", "5m 3",
        ] {
            assert!(parse_duration(text).is_err(), "{text:?} was accepted");
        }
        assert!(parse_duration("99999999999999999999s").is_err());
        assert!(parse_duration("18446744073709551615y").is_err());
    }

    #[test]
    fn formats_like_the_files_already_on_disk() {
        let format = |secs, nanos| format_duration(Duration::new(secs, nanos));
        assert_eq!(format(0, 0), "0s");
        assert_eq!(format(300, 0), "5m");
        assert_eq!(format(1_800, 0), "30m");
        assert_eq!(format(5_400, 0), "1h 30m");
        assert_eq!(format(86_400, 0), "1day");
        assert_eq!(format(604_800, 0), "7days");
        assert_eq!(format(2_630_016, 0), "1month");
        assert_eq!(format(31_557_600 * 2 + 86_400 + 1, 0), "2years 1day 1s");
        assert_eq!(format(1, 500_000_000), "1s 500ms");
        assert_eq!(format(0, 7_003), "7us 3ns");
    }

    #[test]
    fn what_is_formatted_parses_back() {
        for (secs, nanos) in [
            (0, 0),
            (59, 0),
            (3_661, 0),
            (86_399, 999_999_999),
            (2_630_016 * 3 + 7, 1),
            (
                31_557_600 * 40 + 2_630_016 * 11 + 86_400 * 29 + 86_399,
                123_456_789,
            ),
        ] {
            let duration = Duration::new(secs, nanos);
            assert_eq!(parse_duration(&format_duration(duration)), Ok(duration));
        }
    }

    #[test]
    fn reads_and_writes_a_duration_field() {
        #[derive(serde::Serialize, serde::Deserialize)]
        struct Holder {
            #[serde(with = "super::serde")]
            value: Duration,
        }

        let holder: Holder = serde_json::from_str(r#"{"value":"1h 30m"}"#).unwrap_or(Holder {
            value: Duration::ZERO,
        });
        assert_eq!(holder.value, Duration::from_secs(5_400));
        assert_eq!(
            serde_json::to_string(&holder).unwrap_or_default(),
            r#"{"value":"1h 30m"}"#
        );
        assert!(serde_json::from_str::<Holder>(r#"{"value":"soon"}"#).is_err());
        assert!(serde_json::from_str::<Holder>(r#"{"value":300}"#).is_err());
    }
}
