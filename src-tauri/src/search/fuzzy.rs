//! fzf-style fuzzy matching for file names (subsequence match with bonuses for word starts,
//! path separators and consecutive characters; the fzy scoring scheme).

const GAP_LEADING: f64 = -0.005;
const GAP_TRAILING: f64 = -0.005;
const GAP_INNER: f64 = -0.01;
const CONSECUTIVE: f64 = 1.0;
const MAX_LEN: usize = 512;

#[derive(Debug, Clone, PartialEq)]
pub struct FuzzyMatch {
    pub score: f64,
    /// Char indexes of the matched characters in the haystack.
    pub positions: Vec<usize>,
}

fn bonus_at(hay: &[char], i: usize) -> f64 {
    if i == 0 {
        return 0.9;
    }
    let prev = hay[i - 1];
    let cur = hay[i];
    match prev {
        '/' => 0.9,
        '-' | '_' | ' ' => 0.8,
        '.' => 0.6,
        p if p.is_lowercase() && cur.is_uppercase() => 0.7,
        _ => 0.0,
    }
}

/// Smart case: an all-lowercase query matches case-insensitively, any uppercase makes it exact.
pub fn fuzzy_match(query: &str, haystack: &str) -> Option<FuzzyMatch> {
    let q: Vec<char> = query.chars().filter(|c| !c.is_whitespace()).collect();
    let hay: Vec<char> = haystack.chars().collect();
    let (n, m) = (q.len(), hay.len());
    if n == 0 {
        return Some(FuzzyMatch { score: 0.0, positions: vec![] });
    }
    if m > MAX_LEN || n > m {
        return None;
    }
    let exact = q.iter().any(|c| c.is_uppercase());
    let eq = |a: char, b: char| if exact { a == b } else { a.to_lowercase().eq(b.to_lowercase()) };

    // Cheap subsequence check first.
    let mut qi = 0;
    for &c in &hay {
        if qi < n && eq(q[qi], c) {
            qi += 1;
        }
    }
    if qi < n {
        return None;
    }

    let bonus: Vec<f64> = (0..m).map(|i| bonus_at(&hay, i)).collect();
    let neg = f64::NEG_INFINITY;
    let mut d = vec![vec![neg; m]; n];
    let mut mm = vec![vec![neg; m]; n];
    for i in 0..n {
        let mut prev_score = neg;
        let gap = if i == n - 1 { GAP_TRAILING } else { GAP_INNER };
        for j in 0..m {
            if eq(q[i], hay[j]) {
                let score = if i == 0 {
                    (j as f64) * GAP_LEADING + bonus[j]
                } else if j > 0 {
                    (mm[i - 1][j - 1] + bonus[j]).max(d[i - 1][j - 1] + CONSECUTIVE)
                } else {
                    neg
                };
                d[i][j] = score;
                prev_score = score.max(prev_score + gap);
            } else {
                prev_score += gap;
            }
            mm[i][j] = prev_score;
        }
    }
    // Backtrack for the positions.
    let mut positions = vec![0usize; n];
    let mut match_required = false;
    let mut j = m;
    for i in (0..n).rev() {
        while j > 0 {
            j -= 1;
            if d[i][j] != neg && (match_required || (d[i][j] - mm[i][j]).abs() < 1e-12) {
                match_required = i > 0 && j > 0 && (mm[i][j] - (d[i - 1][j - 1] + CONSECUTIVE)).abs() < 1e-12;
                positions[i] = j;
                break;
            }
        }
    }
    let mut score = mm[n - 1][m - 1];
    // Prefer matches that live in the file name rather than in the directories.
    let base_start = hay.iter().rposition(|&c| c == '/').map(|p| p + 1).unwrap_or(0);
    if positions[0] >= base_start {
        score += 1.0;
    }
    // Shorter paths first among equals.
    score -= (m as f64) * 0.0005;
    Some(FuzzyMatch { score, positions })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subsequence_required() {
        assert!(fuzzy_match("abc", "a_b_c.md").is_some());
        assert!(fuzzy_match("abd", "abc").is_none());
        assert!(fuzzy_match("", "anything").is_some());
    }

    #[test]
    fn smart_case() {
        assert!(fuzzy_match("readme", "docs/README.md").is_some());
        assert!(fuzzy_match("README", "docs/readme.md").is_none());
    }

    #[test]
    fn file_name_beats_directory_and_boundaries_win() {
        let a = fuzzy_match("plan", "docs/PLAN.md").unwrap();
        let b = fuzzy_match("plan", "planning/notes/other.md").unwrap();
        let c = fuzzy_match("plan", "src/airplane.md").unwrap();
        assert!(a.score > c.score, "{} {}", a.score, c.score);
        assert!(a.score > b.score, "{} {}", a.score, b.score);
    }

    #[test]
    fn consecutive_beats_scattered() {
        let a = fuzzy_match("sea", "src/search.rs").unwrap();
        let b = fuzzy_match("sea", "src/s_e_a.rs").unwrap();
        assert!(a.score > b.score);
    }

    #[test]
    fn positions_point_at_matched_chars() {
        let m = fuzzy_match("sr", "src/search.rs").unwrap();
        let hay: Vec<char> = "src/search.rs".chars().collect();
        assert_eq!(m.positions.len(), 2);
        assert_eq!(hay[m.positions[0]], 's');
        assert_eq!(hay[m.positions[1]], 'r');
        assert!(m.positions[0] < m.positions[1]);
    }
}
