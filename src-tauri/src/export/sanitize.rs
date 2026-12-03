//! Sanitising of the HTML export.
//!
//! Raw HTML in a document is passed on by pandoc (`raw_html` is on for every format; the docx and
//! typst writers drop it, only the HTML writer keeps it). A document can come from anywhere, so the
//! page pandoc wrote is cleaned here before it is saved: normal formatting survives, scripts,
//! event handlers, frames, forms, styles that load things, and images that do not point at a staged
//! file or a `data:` URI are removed. The `<head>` is pandoc's own (the Lua filter removes the
//! front-matter keys that could put raw markup there), only the body is untrusted.

use ammonia::Builder;
use std::borrow::Cow;

const MATHML: &[&str] = &[
    "math", "semantics", "annotation", "mrow", "mi", "mn", "mo", "mtext", "mspace", "ms", "msup", "msub", "msubsup", "mfrac", "msqrt", "mroot", "mover", "munder", "munderover",
    "mtable", "mtr", "mtd", "mstyle", "mpadded", "mphantom", "menclose", "mmultiscripts", "mprescripts", "none", "mfenced",
];

const ALIGNED: &[&str] = &["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "col", "colgroup", "caption", "img", "center"];

fn safe_style(value: &str) -> bool {
    let v = value.to_ascii_lowercase();
    ["url(", "image-set", "expression", "@import", "\\", "/*", "javascript", "behavior", "binding", "position", "<", "&#"].iter().all(|bad| !v.contains(bad))
}

/// `data:image/...` (what `--embed-resources` writes) or a plain relative file name in the staging folder.
fn safe_img_src(value: &str) -> bool {
    let v = value.trim();
    if let Some(rest) = v.to_ascii_lowercase().strip_prefix("data:image/") {
        return rest.contains(',');
    }
    !v.is_empty() && !v.starts_with('/') && !v.contains("..") && !v.contains(':') && !v.contains("//") && !v.contains(['\\', '?', '#', '\0'])
}

fn builder() -> Builder<'static> {
    let mut b = Builder::default();
    b.add_tags(["section", "tfoot", "input", "main", "figure", "figcaption", "details", "summary", "center", "kbd", "samp", "mark"]);
    b.add_tags(MATHML.iter().copied());
    // Contents of these are dropped with the element (the default would keep their text).
    b.add_clean_content_tags(["iframe", "object", "embed", "noscript", "template", "form", "textarea", "select", "button", "svg"]);
    b.add_generic_attributes(["class", "id", "role", "aria-hidden", "aria-label", "aria-labelledby", "aria-describedby", "tabindex", "dir", "style"]);
    for t in ALIGNED {
        b.add_tag_attributes(t, ["align", "valign", "width", "height"]);
    }
    b.add_tag_attributes("td", ["colspan", "rowspan"]);
    b.add_tag_attributes("th", ["colspan", "rowspan", "scope"]);
    b.add_tag_attributes("ol", ["start", "type", "reversed"]);
    b.add_tag_attributes("ul", ["type"]);
    b.add_tag_attributes("input", ["type", "checked"]);
    b.add_tag_attributes("math", ["display", "xmlns"]);
    b.add_tag_attributes("annotation", ["encoding"]);
    b.add_tag_attributes("mo", ["stretchy", "fence", "separator", "form", "lspace", "rspace"]);
    b.add_tag_attributes("mstyle", ["displaystyle", "scriptlevel", "mathvariant"]);
    b.add_tag_attributes("mi", ["mathvariant"]);
    b.add_tag_attributes("mfrac", ["linethickness"]);
    b.add_tag_attributes("mtable", ["columnalign", "rowspacing", "columnspacing"]);
    b.add_tag_attributes("mtd", ["columnalign"]);
    b.add_tag_attributes("a", ["name"]);
    b.set_tag_attribute_value("input", "disabled", "");
    b.url_schemes(["http", "https", "mailto", "tel", "data"].into_iter().collect());
    b.url_relative(ammonia::UrlRelative::PassThrough);
    b.link_rel(Some("noopener noreferrer"));
    b.attribute_filter(|element, attribute, value| -> Option<Cow<'_, str>> {
        match (element, attribute) {
            ("img", "src") => safe_img_src(value).then(|| Cow::Owned(value.trim().to_owned())),
            ("input", "type") => Some(Cow::Borrowed("checkbox")),
            (_, "style") => safe_style(value).then_some(Cow::Borrowed(value)),
            ("a", "href") if value.trim_start().to_ascii_lowercase().starts_with("data:") => None,
            _ => Some(Cow::Borrowed(value)),
        }
    });
    b
}

/// Cleans the untrusted body markup.
pub fn clean_fragment(html: &str) -> String {
    builder().clean(html).to_string()
}

/// Cleans a complete page written by pandoc: its head is kept, the body goes through [`clean_fragment`].
/// A page without a recognisable `<body>` is cleaned whole (the head loses its markup).
pub fn clean_document(page: &str) -> String {
    let lower = page.to_ascii_lowercase();
    let (Some(open), Some(close)) = (lower.find("<body"), lower.rfind("</body>")) else {
        return clean_fragment(page);
    };
    let Some(gt) = lower[open..].find('>') else { return clean_fragment(page) };
    let start = open + gt + 1;
    if start > close {
        return clean_fragment(page);
    }
    format!("{}<body>\n{}\n</body>\n</html>\n", &page[..open], clean_fragment(&page[start..close]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_normal_formatting_and_alignment() {
        let out = clean_fragment("<p align=\"center\">Hi <b>bold</b> <em>e</em> <a href=\"https://x.org/a\">l</a> <a href=\"#fn1\">n</a></p><table><tr><th align=\"left\">h</th><td colspan=\"2\">c</td></tr></table><ins>new</ins><del>old</del><sup>[1]</sup>");
        for want in ["align=\"center\"", "<b>bold</b>", "href=\"https://x.org/a\"", "href=\"#fn1\"", "align=\"left\"", "colspan=\"2\"", "<ins>new</ins>", "<del>old</del>", "<sup>[1]</sup>"] {
            assert!(out.contains(want), "{want} missing in {out}");
        }
    }

    #[test]
    fn strips_scripts_handlers_frames_forms_and_urls() {
        let out = clean_fragment(
            "<script>alert(1)</script><div onclick=\"x()\" onmouseover=\"y()\">d</div><iframe src=\"http://e.com\"></iframe><form action=\"http://e.com\"><input name=a><button>b</button></form>\
             <style>body{background:url(http://e.com/t)}</style><span style=\"background:url(http://e.com/x)\">s</span><span style=\"color: red\">r</span>\
             <a href=\"javascript:alert(1)\">j</a><a href=\"data:text/html,<b>x</b>\">d</a><object data=\"x\"></object><embed src=\"x\"><svg onload=\"x()\"><script>1</script></svg><link rel=stylesheet href=\"http://e.com/c.css\"><meta http-equiv=refresh content=\"0;url=http://e.com\"><base href=\"http://e.com/\">",
        );
        for bad in ["script", "alert", "onclick", "onmouseover", "iframe", "<form", "<style", "url(", "javascript", "data:text", "object", "embed", "onload", "<link", "<meta", "<base", "<button", "e.com/c.css"] {
            assert!(!out.contains(bad), "{bad} survived in {out}");
        }
        assert!(out.contains("color: red") && out.contains(">d</div>"), "{out}");
    }

    #[test]
    fn images_only_from_data_uris_or_staged_files() {
        let out = clean_fragment(
            "<img src=\"data:image/png;base64,AAAA\" alt=\"ok\"><img src=\"staged-1.png\" alt=\"two\"><img src=\"http://e.com/x.png\"><img src=\"file:///etc/passwd\"><img src=\"/etc/hosts\"><img src=\"../x.png\"><img src=\"data:text/html;base64,AAAA\"><img src=\"//e.com/x.png\">",
        );
        assert_eq!(out.matches("src=").count(), 2, "{out}");
        assert!(out.contains("data:image/png;base64,AAAA") && out.contains("staged-1.png"), "{out}");
    }

    #[test]
    fn task_list_checkboxes_survive_but_stay_disabled() {
        let out = clean_fragment("<ul><li><input type=\"checkbox\" checked> done</li><li><input type=\"text\" name=\"q\" value=\"v\"> x</li></ul>");
        assert_eq!(out.matches("type=\"checkbox\"").count(), 2, "{out}");
        assert!(!out.contains("type=\"text\"") && !out.contains("name=") && !out.contains("value="), "{out}");
        assert_eq!(out.matches("disabled").count(), 2, "{out}");
    }

    #[test]
    fn mathml_survives() {
        let out = clean_fragment("<span class=\"math inline\"><math display=\"inline\" xmlns=\"http://www.w3.org/1998/Math/MathML\"><semantics><mrow><msup><mi>x</mi><mn>2</mn></msup></mrow><annotation encoding=\"application/x-tex\">x^2</annotation></semantics></math></span>");
        assert!(out.contains("<math") && out.contains("<msup>") && out.contains("annotation"), "{out}");
    }

    #[test]
    fn document_head_is_kept_and_body_cleaned() {
        let page = "<!DOCTYPE html>\n<html><head><meta charset=\"utf-8\"><title>T</title><style>p{color:red}</style></head>\n<body class=\"x\">\n<p>hi</p><script>alert(1)</script></body>\n</html>\n";
        let out = clean_document(page);
        assert!(out.contains("<style>p{color:red}</style>") && out.contains("<title>T</title>") && out.contains("<p>hi</p>"), "{out}");
        assert!(!out.contains("alert") && !out.contains("<script"), "{out}");
        assert_eq!(out.matches("</html>").count(), 1);
    }

    #[test]
    fn a_fake_body_end_inside_the_content_cannot_leave_markup() {
        let page = "<html><head></head><body><p>a</p></body><script>alert(1)</script><p>b</p></body></html>";
        let out = clean_document(page);
        assert!(!out.contains("alert"), "{out}");
    }
}
