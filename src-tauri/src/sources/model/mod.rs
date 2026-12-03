//! The source trail's data and rules (M5c): the captured-page store, the quote matcher, the citation
//! footnote grammar and how a citation's status is decided.
//!
//! Plain Rust (std, serde, regex, pulldown-cmark, sha2, chrono, unicode-normalization, caseless,
//! `crate::fsutil`, `crate::guard`; no Tauri types): the app uses it through `crate::sources`, and the `amark`
//! command line tool compiles this folder with `#[path]`, so `amark sources` works with AMark closed.

pub mod check;
pub mod citations;
pub mod quote;
pub mod store;

pub use check::{RecheckResult, RecheckStatus};
#[allow(unused_imports)] // the app and `amark` use different ones
pub use check::QuoteOutcome;
pub use quote::QuoteCheck;
#[allow(unused_imports)] // the app and `amark` use different ones
pub use store::{CapturedBy, NewCapture, Source, Store};
