//! Why a computer is not reached, and what to do about it, in the user's words.

/// The shell's status for a command it did not find: neither `omoi` nor `omp` is there.
const NOT_FOUND: i32 = 127;
/// What the login shell ends with when there is no omoi and its omp did not start a hub: oh-my-pi's own omp.
const NOT_OMOI: i32 = 120;

/// What the login shell runs, here and over ssh: `omoi remote stdio`, or `omp remote stdio` where there is no omoi, as
/// where the installer left the name omp to oh-my-pi.
pub const REMOTE: &str = "command -v omoi >/dev/null && exec omoi remote stdio; command -v omp >/dev/null || exit 127; omp remote stdio || exit 120";

/// How Omoi is installed, said where it is missing.
const INSTALL: &str = "curl -fsSL https://omoi.sh/install | bash";

/// Why the command that reaches a computer ended before the computer said it is ready: from what it said last on
/// stderr and its exit status. `host` is the computer's name for ssh, when ssh reaches it. ssh ends with 255 for each
/// of its own failures and tells which only in words, OpenSSH's own; one it does not tell so is said as ssh said it.
/// It is said under the computer's name, so it names the computer only in a command to run.
pub fn unreached(said: &str, status: Option<i32>, host: Option<&str>) -> String {
	let last = said.lines().map(str::trim).rfind(|line| !line.is_empty()).unwrap_or("");
	if status == Some(NOT_FOUND) {
		return match host {
			Some(_) => format!("Omoi is not installed there, or not on the PATH of its login shell. Install it there: {INSTALL}"),
			None => format!("Omoi is not installed here, or not on the PATH of your login shell. Install it: {INSTALL}"),
		};
	}
	if status == Some(NOT_OMOI) {
		return match host {
			Some(_) => format!("The omp there is oh-my-pi's own, not Omoi. Install Omoi there: {INSTALL}"),
			None => format!("The omp here is oh-my-pi's own, not Omoi. Install Omoi: {INSTALL}"),
		};
	}
	let Some(host) = host else { return plain(last) };
	let says = |words: &str| said.contains(words);
	if says("Could not resolve hostname") {
		"This name is not known. Check it, and the network.".to_owned()
	} else if says("Connection refused") {
		"It refused the connection: ssh does not run there, or on another port.".to_owned()
	} else if says("timed out") || says("No route to host") || says("Network is unreachable") {
		"It does not answer: it may be off, or out of reach from here.".to_owned()
	} else if says("REMOTE HOST IDENTIFICATION HAS CHANGED") {
		"Its key changed since you last connected. Find out why before you trust it again.".to_owned()
	} else if says("Host key verification failed") {
		format!("Its key is not confirmed yet. Run ssh {host} once in a terminal and confirm it.")
	} else if says("Permission denied") {
		format!("It did not let you log in. Run ssh {host} once in a terminal to see why.")
	} else {
		plain(last)
	}
}

fn plain(last: &str) -> String {
	if last.is_empty() { "No answer.".to_owned() } else { last.to_owned() }
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn each_cause_has_its_own_advice() {
		let ssh = |said: &str| unreached(said, Some(255), Some("box"));
		// Each cause is told apart; only an unconfirmed key and a refused login send the user to a terminal.
		let causes = [
			ssh("ssh: Could not resolve hostname box: Name or service not known"),
			ssh("ssh: connect to host box port 22: Connection refused"),
			ssh("ssh: connect to host box port 22: Connection timed out"),
			ssh("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed."),
			ssh("Host key verification failed."),
			ssh("me@box: Permission denied (publickey)."),
			unreached("zsh: command not found: omp", Some(127), Some("box")),
			unreached("omp: unknown command 'remote'", Some(NOT_OMOI), Some("box")),
		];
		for (at, cause) in causes.iter().enumerate() {
			assert!(causes[..at].iter().all(|other| other != cause), "{cause}");
			assert_eq!(cause.contains("Run ssh box once in a terminal"), at == 4 || at == 5, "{cause}");
		}
		assert!(unreached("", Some(127), None).starts_with("Omoi is not installed here"));
		// What the shell ran tells oh-my-pi's own omp, whatever it said.
		assert_eq!(unreached("anything", Some(NOT_OMOI), None), format!("The omp here is oh-my-pi's own, not Omoi. Install Omoi: {INSTALL}"));
		assert!(REMOTE.ends_with(&format!("|| exit {NOT_OMOI}")) && REMOTE.contains(&format!("|| exit {NOT_FOUND}")));
		assert_eq!(ssh("kex_exchange_identification: read: Connection reset by peer"), "kex_exchange_identification: read: Connection reset by peer");
		assert_eq!(unreached("No answer within 20 seconds.", None, Some("box")), "No answer within 20 seconds.");
	}
}
