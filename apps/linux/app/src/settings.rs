//! What the owner chose: the computers, and how the app looks. One JSON file in the user's config folder.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// The app's name as a program, and of the folders it keeps its settings and data in. `omoi` is Home's.
pub const NAME: &str = "omoi-desktop";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
	#[default]
	System,
	Dark,
	Light,
}

/// How much of a session's work a conversation shows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Detail {
	Everything,
	#[default]
	Steps,
	Answers,
}

/// A computer and how to reach it: this one, one over SSH, or a command of the owner's that speaks the same.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComputerConfig {
	/// Names its folder of kept conversations; never changes.
	pub id: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub name: Option<String>,
	/// A host as `ssh` knows it, from `~/.ssh/config` or as `user@host`.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub ssh: Option<String>,
	/// The command that runs `omp remote stdio`, in place of the one this app knows.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub command: Option<Vec<String>>,
}

impl ComputerConfig {
	pub fn this() -> ComputerConfig {
		ComputerConfig { id: "this".into(), name: None, ssh: None, command: None }
	}

	/// The command that reaches its `omoi remote stdio`, or `omp remote stdio` where there is no omoi: the installer
	/// leaves the name omp to oh-my-pi where that is installed. Both are found through the login shell's PATH, here and
	/// over SSH.
	pub fn argv(&self) -> Vec<String> {
		const REMOTE: &str = "command -v omoi >/dev/null && exec omoi remote stdio; exec omp remote stdio";
		if let Some(command) = &self.command {
			return command.clone();
		}
		match &self.ssh {
			// Compressed, the frames are about as small as they get. ssh asks nothing here, where nobody could answer: what
			// it needs it says, and the computer tells the user to run ssh once in a terminal. It gives up on a host that
			// does not answer, and a link that died unnoticed is found within a minute.
			Some(host) => {
				let options = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15"];
				let remote = format!("exec \"$SHELL\" -lc '{REMOTE}'");
				["ssh", "-C", "-T"].into_iter().chain(options).map(str::to_owned).chain(["--".to_owned(), host.clone(), remote]).collect()
			}
			None => {
				let shell = std::env::var("SHELL").ok().filter(|shell| !shell.is_empty()).unwrap_or_else(|| "/bin/sh".into());
				vec![shell, "-lc".into(), REMOTE.into()]
			}
		}
	}

	/// A computer reached through ssh as `host`. Its id is the host's own, so that its data is never another's.
	pub fn over_ssh(host: &str) -> ComputerConfig {
		ComputerConfig { id: omoi_core::hosts::storage_id(host), name: None, ssh: Some(host.to_owned()), command: None }
	}

	/// What the list calls it before the computer says its own name.
	pub fn fallback_name(&self) -> String {
		self.name.clone().or(self.ssh.clone()).unwrap_or_else(|| "This computer".into())
	}
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
	#[serde(default)]
	pub mode: Mode,
	/// `None` follows the computer.
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub dark_theme: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub light_theme: Option<String>,
	/// GNOME's accent color in place of the theme's.
	#[serde(default)]
	pub system_accent: bool,
	#[serde(default)]
	pub detail: Detail,
	/// The sidebar shows tiles only.
	#[serde(default)]
	pub slim: bool,
	#[serde(default = "default_computers")]
	pub computers: Vec<ComputerConfig>,
}

fn default_computers() -> Vec<ComputerConfig> {
	vec![ComputerConfig::this()]
}

impl Default for Settings {
	fn default() -> Self {
		Settings { mode: Mode::System, dark_theme: None, light_theme: None, system_accent: false, detail: Detail::Steps, slim: false, computers: default_computers() }
	}
}

fn file() -> PathBuf {
	gtk::glib::user_config_dir().join(NAME).join("settings.json")
}

impl Settings {
	pub fn load() -> Settings {
		match std::fs::read(file()) {
			Ok(data) => serde_json::from_slice(&data).unwrap_or_else(|error| {
				// Kept aside, not overwritten: the owner may have written it by hand.
				let aside = file().with_extension("json.unreadable");
				let _ = std::fs::rename(file(), &aside);
				eprintln!("{NAME}: the settings could not be read ({error}); they are in {} now", aside.display());
				Settings::default()
			}),
			Err(_) => Settings::default(),
		}
	}

	pub fn save(&self) {
		let path = file();
		let written = path
			.parent()
			.map_or(Ok(()), std::fs::create_dir_all)
			.and_then(|()| std::fs::write(path.with_extension("json.new"), serde_json::to_vec_pretty(self).expect("settings are JSON")))
			.and_then(|()| std::fs::rename(path.with_extension("json.new"), &path));
		if let Err(error) = written {
			eprintln!("{NAME}: the settings were not saved: {error}");
		}
	}
}

/// The hosts of the user's ssh configuration, with the files it includes.
pub fn ssh_hosts() -> Vec<String> {
	let folder = gtk::glib::home_dir().join(".ssh");
	let config = folder.join("config");
	let Ok(text) = std::fs::read_to_string(&config) else { return Vec::new() };
	let full = |path: &std::path::Path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned()).to_string_lossy().into_owned();
	omoi_core::hosts::hosts(&full(&config), &text, &mut |pattern| {
		// As ssh reads it: from the home folder with `~`, else from ~/.ssh, with `*` and `?` in the file name.
		let path = match pattern.strip_prefix("~/") {
			Some(rest) => gtk::glib::home_dir().join(rest),
			None => folder.join(pattern),
		};
		let (Some(parent), Some(name)) = (path.parent(), path.file_name().and_then(|name| name.to_str())) else { return Vec::new() };
		let mut files: Vec<std::path::PathBuf> = std::fs::read_dir(parent)
			.into_iter()
			.flatten()
			.flatten()
			.map(|item| item.path())
			.filter(|file| file.file_name().and_then(|found| found.to_str()).is_some_and(|found| omoi_core::hosts::fits(name, found)))
			.collect();
		files.sort();
		files.iter().filter_map(|file| std::fs::read_to_string(file).ok().map(|text| (full(file), text))).collect()
	})
}
