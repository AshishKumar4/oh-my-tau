/** Settings declared by this domain (see `config/registry.ts`). */
import { register } from "../config/registry";

export const cfgRemoteHost = register({
	id: "remote.host",
	type: "string",
	default: "",
	ui: {
		tab: "interaction",
		group: "Remote",
		label: "Remote Address",
		description:
			"Address a paired phone reaches this PC at, on a private network that forwards to `omp remote` (such as this PC's Tailscale address)",
	},
});
