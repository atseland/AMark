//! Post-processing of pandoc's .docx: reply threading for Word comments, and the relationships of
//! links inside comments.
//!
//! Word links a reply to its parent through `word/commentsExtended.xml`
//! (`<w15:commentEx w15:paraId=".." w15:paraIdParent=".."/>`), where the ids are `w14:paraId`
//! attributes on the comments' paragraphs in `word/comments.xml`.

use crate::error::{AppError, AppResult};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;

const W14: &str = "http://schemas.microsoft.com/office/word/2010/wordml";
const W15: &str = "http://schemas.microsoft.com/office/word/2012/wordml";
const CE_CONTENT_TYPE: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml";
const CE_REL_TYPE: &str = "http://schemas.microsoft.com/office/2011/relationships/commentsExtended";

#[derive(serde::Deserialize)]
struct Link {
    id: i64,
    parent: i64,
}

fn para_id(n: i64) -> String {
    // 8 hex digits below 0x80000000, as Word requires.
    format!("{:08X}", 0x1A2B_0000 + n as u32)
}

/// Adds `w14:paraId` to the last paragraph of every comment; returns the new XML and a map
/// comment id -> paraId.
fn tag_paragraphs(xml: &str) -> (String, HashMap<i64, String>) {
    let mut out = String::with_capacity(xml.len() + 1024);
    let mut ids = HashMap::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<w:comment ") {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        let Some(end) = after.find("</w:comment>") else {
            out.push_str(after);
            rest = "";
            break;
        };
        let (body, tail) = after.split_at(end);
        let id = body
            .split("w:id=\"")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .and_then(|s| s.parse::<i64>().ok());
        let p = [body.rfind("<w:p>"), body.rfind("<w:p ")].into_iter().flatten().max();
        match (id, p) {
            (Some(id), Some(p)) => {
                let pid = para_id(id);
                out.push_str(&body[..p]);
                if body[p..].starts_with("<w:p>") {
                    out.push_str(&format!("<w:p w14:paraId=\"{pid}\">"));
                } else {
                    out.push_str(&format!("<w:p w14:paraId=\"{pid}\" "));
                }
                out.push_str(&body[p + 5..]);
                ids.insert(id, pid);
            }
            _ => out.push_str(body),
        }
        rest = tail;
    }
    out.push_str(rest);
    (out, ids)
}

/// The `<Relationship .../>` elements of `rels` whose ids `xml` refers to (`r:id="..."`).
fn referenced_relationships(xml: &str, rels: &str) -> Vec<String> {
    let used: std::collections::HashSet<&str> = xml.split("r:id=\"").skip(1).filter_map(|s| s.split('"').next()).collect();
    rels.split("<Relationship ")
        .skip(1)
        .filter_map(|s| {
            let body = &s[..s.find("/>")?];
            let id = body.split("Id=\"").nth(1)?.split('"').next()?;
            used.contains(id).then(|| format!("<Relationship {body}/>"))
        })
        .collect()
}

/// pandoc writes a link inside a comment as `r:id`, but puts the relationship only in the main
/// document's list; Word reads a part's ids from that part's own `.rels` and calls the file broken.
fn link_comment_relationships(entries: &mut Vec<(String, Vec<u8>)>) -> bool {
    const RELS: &str = "word/_rels/comments.xml.rels";
    let get = |name: &str| entries.iter().find(|(n, _)| n == name).map(|(_, d)| String::from_utf8_lossy(d).into_owned());
    let (Some(comments), Some(document)) = (get("word/comments.xml"), get("word/_rels/document.xml.rels")) else { return false };
    if get(RELS).is_some() {
        return false;
    }
    let found = referenced_relationships(&comments, &document);
    if found.is_empty() {
        return false;
    }
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">{}</Relationships>",
        found.concat()
    );
    entries.push((RELS.into(), xml.into_bytes()));
    true
}

/// Adds `commentsExtended.xml` for the reply links in `entries`.
fn add_threads(entries: &mut Vec<(String, Vec<u8>)>, links: &[Link]) -> bool {
    if links.is_empty() {
        return false;
    }
    let find = |entries: &[(String, Vec<u8>)], name: &str| entries.iter().position(|(n, _)| n == name);
    let Some(ci) = find(entries, "word/comments.xml") else { return false };
    let comments = String::from_utf8_lossy(&entries[ci].1).into_owned();
    let (mut tagged, ids) = tag_paragraphs(&comments);
    if !tagged.contains("xmlns:w14=") {
        tagged = tagged.replacen("<w:comments ", &format!("<w:comments xmlns:w14=\"{W14}\" "), 1);
    }
    entries[ci].1 = tagged.into_bytes();

    let mut ex = format!("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<w15:commentsEx xmlns:w15=\"{W15}\">");
    let mut all: Vec<_> = ids.iter().collect();
    all.sort_by_key(|(id, _)| **id);
    let parents: HashMap<i64, i64> = links.iter().map(|l| (l.id, l.parent)).collect();
    for (id, pid) in all {
        match parents.get(id).and_then(|p| ids.get(p)) {
            Some(parent_pid) => ex.push_str(&format!("<w15:commentEx w15:paraId=\"{pid}\" w15:paraIdParent=\"{parent_pid}\" w15:done=\"0\"/>")),
            None => ex.push_str(&format!("<w15:commentEx w15:paraId=\"{pid}\" w15:done=\"0\"/>")),
        }
    }
    ex.push_str("</w15:commentsEx>");
    entries.push(("word/commentsExtended.xml".into(), ex.into_bytes()));

    if let Some(i) = find(entries, "[Content_Types].xml") {
        let ct = String::from_utf8_lossy(&entries[i].1).into_owned();
        let add = format!("<Override PartName=\"/word/commentsExtended.xml\" ContentType=\"{CE_CONTENT_TYPE}\"/>");
        entries[i].1 = ct.replacen("</Types>", &format!("{add}</Types>"), 1).into_bytes();
    }
    if let Some(i) = find(entries, "word/_rels/document.xml.rels") {
        let rels = String::from_utf8_lossy(&entries[i].1).into_owned();
        let add = format!("<Relationship Id=\"rIdAmarkCommentsEx\" Type=\"{CE_REL_TYPE}\" Target=\"commentsExtended.xml\"/>");
        entries[i].1 = rels.replacen("</Relationships>", &format!("{add}</Relationships>"), 1).into_bytes();
    }
    true
}

/// Finishes the comments of pandoc's .docx: reply threads (from the filter's manifest, empty when
/// there are none) and the relationships of links inside comments. Rewrites the file only if needed.
pub fn finish_comments(docx: &Path, manifest_json: &str) -> AppResult<()> {
    let links: Vec<Link> = if manifest_json.trim().is_empty() { vec![] } else { serde_json::from_str(manifest_json)? };
    let mut zin = zip::ZipArchive::new(std::fs::File::open(docx)?).map_err(|e| AppError::Other(e.to_string()))?;
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    for i in 0..zin.len() {
        let mut f = zin.by_index(i).map_err(|e| AppError::Other(e.to_string()))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)?;
        let name = f.name().map_err(|e| AppError::Other(e.to_string()))?.into_owned();
        entries.push((name, buf));
    }
    let linked = link_comment_relationships(&mut entries);
    if !add_threads(&mut entries, &links) && !linked {
        return Ok(());
    }
    let tmp = docx.with_extension("docx.tmp");
    {
        let mut zout = zip::ZipWriter::new(std::fs::File::create(&tmp)?);
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in &entries {
            zout.start_file(name.as_str(), opts).map_err(|e| AppError::Other(e.to_string()))?;
            zout.write_all(data)?;
        }
        zout.finish().map_err(|e| AppError::Other(e.to_string()))?;
    }
    std::fs::rename(&tmp, docx)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_the_last_paragraph_of_each_comment() {
        let xml = r#"<w:comments xmlns:w="x"><w:comment w:id="0" w:author="A"><w:p><w:r/></w:p></w:comment><w:comment w:id="1" w:author="B"><w:p><w:pPr/></w:p><w:p w:rsidR="1"><w:r/></w:p></w:comment></w:comments>"#;
        let (out, ids) = tag_paragraphs(xml);
        assert_eq!(ids.len(), 2);
        assert!(out.contains(&format!("<w:p w14:paraId=\"{}\">", ids[&0])));
        assert!(out.contains(&format!("<w:p w14:paraId=\"{}\" w:rsidR=\"1\">", ids[&1])));
        // The first paragraph of comment 1 is untouched.
        assert!(out.contains("<w:p><w:pPr/></w:p>"));
    }

    #[test]
    fn comment_links_get_relationships_of_their_own() {
        let rels = r#"<Relationships><Relationship Type="t/hyperlink" Id="rId10" Target="https://example.org/a" TargetMode="External" /><Relationship Type="t/styles" Id="rId1" Target="styles.xml" /></Relationships>"#;
        let mut entries = vec![
            ("word/comments.xml".to_owned(), br#"<w:comments><w:hyperlink r:id="rId10"/></w:comments>"#.to_vec()),
            ("word/_rels/document.xml.rels".to_owned(), rels.as_bytes().to_vec()),
        ];
        assert!(link_comment_relationships(&mut entries));
        let added = String::from_utf8(entries.last().unwrap().1.clone()).unwrap();
        assert!(added.contains("Id=\"rId10\"") && added.contains("https://example.org/a") && !added.contains("styles.xml"), "{added}");
        assert!(!link_comment_relationships(&mut entries), "only once");
    }
}
