/** Settings declared by this domain (see `config/registry.ts`). */
import { register } from "../config/registry";

export const cfgUpdateAuto = register({
	id: "update.auto",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Update Omoi",
		description:
			"Once a day, install a newer Omoi release beside the one running; the next session starts it. Off: only `omoi update` does. A build from source is never updated",
	},
});
