//! The hosts of the user's ssh configuration, so that a computer can be added by the name the user gave it there.

use std::collections::HashSet;

/// The hosts that `Host` lines name, in order and once each, without patterns. `config` is the file `text` is read
/// from; `include` gives the files an `Include` line names, as ssh finds them, each by its full path and with its text.
/// A file is read once, so that files that include each other end.
pub fn hosts(config: &str, text: &str, include: &mut dyn FnMut(&str) -> Vec<(String, String)>) -> Vec<String> {
	let mut found = Vec::new();
	let mut read = HashSet::from([config.to_owned()]);
	gather(text, include, &mut read, &mut found);
	found
}

fn gather(text: &str, include: &mut dyn FnMut(&str) -> Vec<(String, String)>, read: &mut HashSet<String>, found: &mut Vec<String>) {
	for line in text.lines() {
		let line = line.trim();
		if line.is_empty() || line.starts_with('#') {
			continue;
		}
		let (keyword, rest) = line.split_once(|c: char| c.is_whitespace() || c == '=').unwrap_or((line, ""));
		// As OpenSSH reads it: a word from `#` on is a comment, to the end of the line.
		let words: Vec<&str> = rest.trim_start_matches(|c: char| c.is_whitespace() || c == '=').split_whitespace().take_while(|word| !word.starts_with('#')).map(|word| word.trim_matches('"')).collect();
		if keyword.eq_ignore_ascii_case("host") {
			for host in words.into_iter().filter(|word| !word.is_empty() && !word.contains(['*', '?']) && !word.starts_with('!')) {
				if !found.iter().any(|known| known == host) {
					found.push(host.to_owned());
				}
			}
		} else if keyword.eq_ignore_ascii_case("include") {
			for path in words {
				for (file, included) in include(path) {
					if read.insert(file) {
						gather(&included, include, read, found);
					}
				}
			}
		}
	}
}

/// The name a computer reached as `host` keeps its data under. Two hosts never share one, also when one was taken away
/// and another added: letters, digits and `-` stand for themselves, every other byte for `_` and its two hex digits.
pub fn storage_id(host: &str) -> String {
	let mut id = String::from("ssh-");
	for byte in host.bytes() {
		if byte.is_ascii_alphanumeric() || byte == b'-' {
			id.push(byte as char);
		} else {
			id.push_str(&format!("_{byte:02x}"));
		}
	}
	id
}

/// Whether a name fits a pattern of ssh's: `*` for any letters, `?` for one.
pub fn fits(pattern: &str, name: &str) -> bool {
	match pattern.chars().next() {
		None => name.is_empty(),
		Some('*') => (0..=name.len()).filter(|at| name.is_char_boundary(*at)).any(|at| fits(&pattern[1..], &name[at..])),
		Some('?') => name.chars().next().is_some_and(|first| fits(&pattern[1..], &name[first.len_utf8()..])),
		Some(letter) => name.starts_with(letter) && fits(&pattern[letter.len_utf8()..], &name[letter.len_utf8()..]),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn hosts_are_named_ones_only() {
		let config = "# mine\nHost box build-* # the build ones\n  HostName 10.0.0.2\nHost=pi !bad\nInclude config.d/* # more\nhost box\nMatch all\n";
		let mut asked = Vec::new();
		let found = hosts("/c/config", config, &mut |path| {
			asked.push(path.to_owned());
			// It includes itself and the file that included it: each is read once.
			vec![("/c/config.d/a".to_owned(), "Host gpu ?x\nInclude config.d/* ~/.ssh/config\n".to_owned()), ("/c/config".to_owned(), config.to_owned())]
		});
		assert_eq!(found, ["box", "pi", "gpu"]);
		assert_eq!(asked, ["config.d/*", "config.d/*", "~/.ssh/config"]);
		assert!(fits("*.conf", "work.conf") && fits("h?st", "host") && !fits("*.conf", "work.txt"));
	}

	#[test]
	fn hosts_that_differ_keep_their_data_apart() {
		assert_eq!(storage_id("build-box"), "ssh-build-box");
		assert_ne!(storage_id("build.example"), storage_id("build-example"));
		assert_ne!(storage_id("a_2e"), storage_id("a."));
		assert_eq!(storage_id("me@pi"), "ssh-me_40pi");
	}
}
