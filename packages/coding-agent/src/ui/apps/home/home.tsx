/** @jsxImportSource @oh-my-pi/pi-tui */
/** Home: every session and terminal of this PC on one screen, each one a key away. */
import type { Accessor, JSXNode } from "@oh-my-pi/pi-tui";
import { HOME_ROLE } from "../../styles/apps/home/look";
import type { HomeModel } from "./model";

export function Home(props: { readonly model: HomeModel; readonly rows: Accessor<number> }): JSXNode {
	const { model, rows } = props;
	return (
		<canvas
			paint={() => []}
			term={{ role: HOME_ROLE, home: model, rows }}
			onKey={key => model.key(key)}
			onPaste={paste => model.paste(paste.text)}
			onAction={act => model.click(act)}
			onMouse={mouse => {
				if (mouse.button !== "wheel-up" && mouse.button !== "wheel-down") return false;
				model.move(mouse.button === "wheel-up" ? -1 : 1);
				return true;
			}}
		/>
	);
}
