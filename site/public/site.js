// The screens of the page: Omoi's three apps, drawn in HTML and moved by short scripts with made-up sessions.
"use strict";

const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
let paused = false;

const $ = (selector, within = document) => within.querySelector(selector);
const $$ = (selector, within = document) => [...within.querySelectorAll(selector)];
/** An element from its HTML. */
function make(html) {
	const template = document.createElement("template");
	template.innerHTML = html.trim();
	return template.content.firstElementChild;
}
const icon = (name, more = "") => `<svg class="i ${more}" viewBox="0 0 16 16" aria-hidden="true"><use href="#i-${name}"/></svg>`;

// ─── Time ───────────────────────────────────────────────────────────────────

/** Thrown out of a scene that is left or begun anew. */
class Left extends Error {}

/** The time of one run of a scene: it stands still while the page is paused, and ends when the scene is left. */
class Clock {
	isLive = true;
	async wait(ms) {
		if (!still) {
			for (let left = ms; left > 0; ) {
				const step = Math.min(left, 50);
				await new Promise(resolve => setTimeout(resolve, step));
				if (!this.isLive) throw new Left();
				if (!paused && !document.hidden) left -= step;
			}
		}
		if (!this.isLive) throw new Left();
	}
}

/** Runs `scene` again and again while `element` is in view. Without motion it runs once, at once, to its last picture. */
function play(element, scene) {
	let clock;
	const run = async mine => {
		try {
			do await scene(mine);
			while (!still);
		} catch (error) {
			if (!(error instanceof Left)) throw error;
		}
	};
	new IntersectionObserver(
		([entry]) => {
			if (entry.isIntersecting && !clock) run((clock = new Clock()));
			else if (!entry.isIntersecting && clock && !still) {
				clock.isLive = false;
				clock = undefined;
			}
		},
		{ rootMargin: "60px 0px" },
	).observe(element);
}

// ─── Text ───────────────────────────────────────────────────────────────────

/** `**bold**` and `` `code` `` as HTML, whole, or each word an element of its own that has not come yet. */
function rich(text, inWords = false) {
	return text
		.split(/(\*\*.+?\*\*|`.+?`)/)
		.filter(Boolean)
		.map(part => {
			const tag = part.startsWith("**") ? "b" : part.startsWith("`") ? "code" : undefined;
			const plain = tag === "b" ? part.slice(2, -2) : tag ? part.slice(1, -1) : part;
			const wrap = html => (tag ? `<${tag}>${html}</${tag}>` : html);
			if (!inWords) return wrap(plain);
			return wrap(plain.split(/(?<= )/).map(word => `<span class="w" hidden>${word}</span>`).join(""));
		})
		.join("");
}

/** Types `text` into a field, letter by letter. */
async function type(clock, put, text, pace = 34) {
	put.classList.add("has");
	if (still) return void (put.textContent = text);
	put.textContent = "";
	for (const letter of text) {
		put.textContent += letter;
		await clock.wait(pace * (0.6 + Math.random() * 0.9));
	}
}

// ─── A conversation ─────────────────────────────────────────────────────────

const STEP = { file: "", term: "ran", pen: "edit" };

/** A conversation, as the Mac and the iPhone draw it. */
class Chat {
	constructor(body) {
		this.body = body;
	}
	add(html, within = this.body) {
		const element = make(html);
		within.append(element);
		this.follow();
		return element;
	}
	follow() {
		this.body.scrollTop = this.body.scrollHeight;
	}
	mine(text) {
		return this.add(`<div class="mine">${rich(text)}</div>`);
	}
	think(title, text) {
		return this.add(`<div class="thought-of"><b>${title}</b>${text}</div>`);
	}
	step(kind, label, busy = true) {
		const step = this.add(`<div class="step ${STEP[kind]} ${busy ? "busy" : ""}">${icon(kind)}<span>${label}</span></div>`);
		return {
			element: step,
			done: (more = "", then = label) => {
				step.classList.remove("busy");
				$("span", step).textContent = then;
				step.insertAdjacentHTML("beforeend", more + icon("chev"));
			},
		};
	}
	said(text, { isItem = false, inWords = false } = {}) {
		const element = this.add(`<div class="said ${isItem ? "item" : ""}">${rich(text, inWords)}</div>`);
		const words = $$(".w", element);
		return { element, count: words.length, show: at => words[at] && ((words[at].hidden = false), this.follow()) };
	}
	ask(question, options) {
		const card = this.add(
			`<div class="asks"><b>${question}</b>${options.map(([label, what]) => `<div class="opt">${label}<small>${what}</small></div>`).join("")}</div>`,
		);
		return { element: card, options: $$(".opt", card), answer: at => answered(card, at) };
	}
}

function answered(card, at) {
	card.classList.add("answered");
	$$(".opt", card)[at].classList.add("taken");
}

/** The same conversation as omp draws it in a terminal. */
class TerminalChat extends Chat {
	think(title, text) {
		return this.add(`<div class="tthink"><b>${title}</b>${text}</div>`);
	}
	step(kind, label) {
		const box = this.add(`<div class="tbox busy" data-top="" data-end=""><span class="${kind === "term" ? "run-it" : ""}">${label}</span></div>`);
		return { element: box, done: (more = "", then = label) => (box.classList.remove("busy"), ($("span", box).innerHTML = then), more && box.insertAdjacentHTML("beforeend", ` ${more}`)) };
	}
	ask(question, options) {
		const card = this.add(
			`<div class="tbox asks" data-top="Ask" data-end=""><b>${question}</b>${options.map(([label, what]) => `<div class="opt">${label}<small>${what}</small></div>`).join("")}</div>`,
		);
		return { element: card, options: $$(".opt", card), answer: at => answered(card, at) };
	}
}

/** An answer that is written, in every view at the same moment. */
async function write(clock, chats, text, { isItem = false, pace = 46 } = {}) {
	const writers = chats.map(chat => chat.said(text, { isItem, inWords: true }));
	for (let at = 0; at < writers[0].count; at++) {
		for (const writer of writers) writer.show(at);
		await clock.wait(pace);
	}
	return writers.map(writer => writer.element);
}

// ─── The list of sessions ───────────────────────────────────────────────────

const HUES = { amber: "#e59a3c", green: "#2fc48d", violet: "#a878f0", blue: "#4a9df0", red: "#ef6a74", teal: "#22b8b5", gold: "#c8a83a" };
const GROUPS = [["needs", "Needs you"], ["replied", "Replied"], ["working", "Working"], ["ready", "Ready"], ["terminals", "Terminals"]];

/** The sign of each agent beside Omoi Agent, as the apps show it. */
const AGENTS = { codex: ["Codex", "❯", "green"], claude: ["Claude Code", "✳\ufe0e", "amber"], agy: ["agy", "↑", "blue"], pi: ["pi", "π", "violet"], omp: ["Oh My Pi", "Ω", "teal"] };
const signOf = agent => {
	const [, sign, hue] = AGENTS[agent];
	return `<i class="by" style="color:${HUES[hue]}">${sign}</i>`;
};

const sessions = () => [
	{ id: "checkout", tile: "💳", hue: "amber", group: "needs", line: "Which orders should the migration cover?", age: "2m" },
	{ id: "storefront", tile: "🧾", hue: "gold", group: "replied", line: "Done. 14 files changed, every test passes", age: "18m" },
	{ id: "media", tile: "🏎️", hue: "green", group: "working", line: "bun test", age: "4m" },
	{ id: "trains", tile: "🚄", hue: "blue", group: "working", line: "Looking up regional passes", age: "42s" },
	{ id: "budget", tile: "💶", hue: "teal", group: "ready", line: "Move the trip sheet to euros", age: "2h" },
	{ id: "headset", tile: "🥽", hue: "violet", group: "ready", line: "Find the lens distortion", age: "1d" },
	{ id: "logs", hue: "teal", group: "terminals", line: "journalctl -f", age: "42m" },
	{ id: "shell", hue: "gold", group: "terminals", line: "~/shop", age: "49m" },
];

/** The list at the left, sorted by what each session needs. A row that changes its place moves there. */
class List {
	rows = new Map();
	constructor(body, items, isTerminal = false) {
		Object.assign(this, { body, items, isTerminal });
		this.draw();
	}
	row(id) {
		return this.rows.get(id);
	}
	set(id, change) {
		const at = this.items.findIndex(item => item.id === id);
		if (at < 0) this.items.unshift({ id, ...change });
		else Object.assign(this.items[at], change);
		this.draw();
	}
	open(id) {
		this.opened = id;
		this.draw();
	}
	draw() {
		const before = new Map([...this.rows].map(([id, row]) => [id, row.getBoundingClientRect().top]));
		const fresh = [];
		for (const [group, title] of GROUPS) {
			const items = this.items.filter(item => item.group === group);
			if (items.length === 0) continue;
			const heading = this.rows.get(title) ?? make(`<div class="group ${group}"></div>`);
			this.rows.set(title, heading);
			heading.innerHTML = `${title} <i>${items.length}</i>`;
			fresh.push(heading, ...items.map(item => this.drawn(item)));
		}
		this.body.replaceChildren(...fresh);
		if (still) return;
		for (const [id, top] of before) {
			const row = this.rows.get(id);
			const moved = row?.isConnected ? top - row.getBoundingClientRect().top : 0;
			if (moved) row.animate([{ transform: `translateY(${moved}px)` }, { transform: "none" }], { duration: 480, easing: "cubic-bezier(.3,.8,.2,1)" });
		}
	}
	drawn(item) {
		const { id, group } = item;
		const row = this.rows.get(id) ?? document.createElement("div");
		this.rows.set(id, row);
		row.className = `row is-${group} ${this.opened === id ? "is-open" : ""}`;
		row.style.setProperty("--hue", HUES[item.hue]);
		const isTerminal = group === "terminals";
		const letter = isTerminal && this.isTerminal ? "›" : id[0].toUpperCase();
		const tile = this.isTerminal || isTerminal ? `<span class="tile letter">${letter}</span>` : `<span class="tile">${item.tile}</span>`;
		const sign = group === "needs" ? " ?" : group === "working" ? (this.isTerminal ? ' <span class="sp"></span>' : '<i class="at"></i>') : group === "replied" ? (this.isTerminal ? ' <span class="t-b">●</span>' : '<i class="at still"></i>') : "";
		const beside = this.isTerminal && isTerminal ? ` <small>${item.line}</small>` : "";
		row.innerHTML = `${tile}<b>${id}${item.agent ? signOf(item.agent) : ""}${sign}${beside}</b><time>${item.age}</time><p>${item.line}</p>`;
		return row;
	}
}

// ─── The Mac's window ───────────────────────────────────────────────────────

const face = (color, bits) =>
	`<svg class="face" viewBox="0 0 7 7" shape-rendering="crispEdges"><rect width="7" height="7" fill="${color}" opacity=".18"/><path fill="${color}" d="${[...bits].map((bit, at) => (bit === "1" ? `M${at % 7} ${Math.floor(at / 7)}h1v1h-1z` : "")).join("")}"/></svg>`;
const FACES = {
	finder: face("#e08bf2", "0111110110001111010111111111101110110111010011001"),
	timer: face("#ffb347", "1011101111111110101011111111011111011000111110111"),
	shrinker: face("#22cfc9", "1101011111111110010011111111001110011110111101011"),
};

class Mac {
	constructor(root) {
		this.root = root;
	}
	/** The window as it is before anything happens, with `items` in the list and `open` shown. */
	reset(items = sessions(), open = "media") {
		this.root.innerHTML = `
			<div class="bar"><div class="lights"><i></i><i></i><i></i></div>${icon("side")}<b>${open}</b><span class="far">3 agents · 41% · $3.42</span>${icon("split")}${icon("find")}${icon("info")}</div>
			<div class="side"><div class="host">${icon("chev")}<span>workstation</span></div><div class="new">${icon("plus")}<span>New</span><kbd>⌘N</kbd></div><div class="list"></div>
			<div class="limits"><span>Claude</span><div class="meter"><i style="width:71%"></i></div><span>71%</span><span>ChatGPT</span><div class="meter"><i style="width:88%"></i></div><span>88%</span></div></div>
			<div class="parts"></div>`;
		this.parts = $(".parts", this.root);
		this.list = new List($(".list", this.root), items);
		this.list.open(open);
		this.part = this.addPart(open, items.find(item => item.id === open), this.parts);
		this.chat = this.part.chat;
		this.pointer = undefined;
		return this;
	}
	title(name, about) {
		$(".bar b", this.root).textContent = name;
		$(".bar .far", this.root).textContent = about;
	}
	addPart(id, item, within) {
		const element = make(`<div class="part"><div class="cap"><span class="tile" style="--hue:${HUES[item.hue]}">${item.tile ?? id[0].toUpperCase()}</span><b>${id}</b>${icon("x")}</div></div>`);
		within.append(element);
		if (item.group === "terminals") {
			const shell = make(`<div class="shell"></div>`);
			element.append(shell);
			return { element, shell };
		}
		element.append(
			make(`<div class="chat"></div>`),
			make(`<div class="pills"></div>`),
			make(`<div class="field"><span class="go">›</span><span class="put">Message ${id}</span>${icon("mic")}${icon("clip")}<span class="with">${item.model ?? "Opus 5.6"}</span></div>`),
		);
		return { element, chat: new Chat($(".chat", element)), pills: $(".pills", element), field: $(".field", element), put: $(".put", element) };
	}
	pills({ working = 2, done = 2, of = 5, now = "Move the suite to one shared pool", edits = true } = {}) {
		this.part.pills.innerHTML = `<div class="pill"><span class="faces">${FACES.finder}${FACES.timer}${FACES.shrinker}</span><em>${working} working</em>${3 - working} done</div>
			<div class="pill"><i class="ring" style="--part:${(100 * done) / of}%"></i><b>${done}/${of}</b><span>${now}</span></div>${edits ? `<div class="pill"><span class="plus">+18</span><span class="minus">−6</span></div>` : ""}`;
	}
	/** Sends what is typed. */
	async send(clock, text, part = this.part) {
		await type(clock, part.put, text);
		await clock.wait(350);
		part.put.classList.remove("has");
		part.put.textContent = `Steer ${$(".cap b", part.element).textContent}`;
		return part.chat.mine(text);
	}
	/** Brings the pointer to the middle of `target`, or to a share of its width and height. */
	async point(clock, target, x = 0.5, y = 0.5, takes = 780) {
		if (!this.pointer) {
			this.pointer = make(`<div class="ptr"><svg viewBox="0 0 15 19"><path d="M1 1v14.2l3.7-3.4 2.4 5.7 2.7-1.1-2.4-5.6h5z" fill="#111" stroke="#fff" stroke-width="1.3" stroke-linejoin="round"/></svg></div>`);
			const { width, height } = this.root.getBoundingClientRect();
			this.pointer.style.transform = `translate(${width * 0.62}px,${height * 0.72}px)`;
			this.root.append(this.pointer);
			await clock.wait(60);
		}
		this.pointer.style.transitionDuration = `${takes}ms`;
		this.pointer.style.transform = this.place(target, x, y);
		await clock.wait(takes + 90);
	}
	place(target, x, y) {
		const [to, own] = [target.getBoundingClientRect(), this.root.getBoundingClientRect()];
		return `translate(${to.left - own.left + to.width * x}px,${to.top - own.top + to.height * y}px)`;
	}
	async click(clock, target, x, y) {
		await this.point(clock, target, x, y);
		this.pointer.classList.add("press");
		await clock.wait(130);
		this.pointer.classList.remove("press");
	}
	pop(html) {
		const element = make(html);
		this.root.append(element);
		return element;
	}
	async shut(clock, element) {
		element.classList.add("gone");
		await clock.wait(200);
		element.remove();
	}
}

/** The conversation most scenes begin with. */
function earlier(chat) {
	chat.mine("The media tests take 9 minutes. Find out why and fix it.");
	chat.step("file", "Ran 1 command, read 2 files", false).done();
	chat.said("Every test starts its own `sharp` worker pool, and starting the pools takes **7 of the 9 minutes**. One shared pool brings the suite to about two.");
	chat.said("`pool.ts` can create the pool once and reset it between tests", { isItem: true });
	chat.said("Nothing outside the tests has to change", { isItem: true });
	chat.said("Shall I make that change?");
}

const DIFF = `<div class="diff"><div class="file">test/resize.test.ts</div><div class="del">-  pool = await createPool(8);</div><div class="add">+  pool = await sharedPool();</div><div>   });</div><div class="del">-  afterAll(() => pool.close());</div></div>`;

const TOUR = [
	["Read", "An answer comes in as it is written. Finished steps fold into one line, and a click opens them.", async (clock, mac) => {
		mac.reset();
		const { chat } = mac;
		await clock.wait(500);
		await mac.send(clock, "The media tests take 9 minutes. Find out why and fix it.");
		const thought = chat.think("Finding the slow part", "Nine minutes is far too long. I will time each file first.");
		await clock.wait(1100);
		const steps = [];
		for (const [kind, now, then] of [["file", "Reading pool.ts", "Read pool.ts"], ["file", "Reading test/resize.test.ts", "Read test/resize.test.ts"], ["term", "bun test --timings"]]) {
			const step = chat.step(kind, now);
			steps.push(step.element);
			await clock.wait(780);
			step.done("", then);
		}
		await clock.wait(420);
		for (const step of [thought, ...steps]) step.remove();
		const fold = chat.step("file", "Ran 1 command, read 2 files", false);
		fold.done();
		const inside = chat.add(`<div class="folded"><div>${DIFF}</div></div>`);
		await write(clock, [chat], "Every test starts its own `sharp` worker pool, and starting the pools takes **7 of the 9 minutes**. One shared pool brings the suite to about two.");
		const edit = chat.step("pen", "Editing 4 files");
		mac.pills({ done: 2 });
		await clock.wait(1300);
		edit.done(`<span class="plus">+18</span><span class="minus">−6</span>`, "Edited 4 files");
		await clock.wait(500);
		await mac.click(clock, edit.element, 0.12);
		edit.element.classList.add("unfolded");
		edit.element.after(inside);
		await clock.wait(30);
		inside.classList.add("open");
		await clock.wait(600);
		chat.follow();
		await write(clock, [chat], "The suite takes **1 minute 54** now.");
		await clock.wait(2400);
	}],
	["Comment", "Select any text and write what you think of it. The comments go along with your next message.", async (clock, mac) => {
		mac.reset();
		const { chat, part } = mac;
		earlier(chat);
		mac.pills();
		await clock.wait(700);
		const said = $$(".said", chat.body)[0];
		said.innerHTML = `Every test starts its own <code>sharp</code> worker pool, and <span class="over">${"starting the pools takes 7 of the 9 minutes.".split(/(?<= )/).map(word => `<span>${word}</span>`).join("")}</span> One shared pool brings the suite to about two.`;
		const words = $$(".over > span", said);
		await mac.point(clock, words[0], 0, 0.6);
		for (const word of words) {
			word.classList.add("marked");
			await mac.point(clock, word, 0.95, 0.6, 90);
		}
		const bubble = mac.pop(`<div class="pop bubble">${icon("say")}<span class="put">Comment</span><em>Keep</em></div>`);
		const set = () => (bubble.style.cssText = `left:0;top:0;translate:${mac.place(words[2], 0, 1.35).slice(10, -1).replace(",", " ")}`);
		set();
		await clock.wait(700);
		await type(clock, $(".put", bubble), "Where do the other two go?");
		await clock.wait(400);
		await mac.click(clock, $("em", bubble));
		await mac.shut(clock, bubble);
		const chip = make(`<div class="chips"><div class="chip">${icon("say")}Where do the other two go?</div></div>`);
		part.field.before(chip);
		await clock.wait(500);
		await type(clock, part.put, "Yes, do it. Keep the leak test as it is.");
		await clock.wait(400);
		chip.remove();
		for (const word of words) word.classList.remove("marked");
		part.put.classList.remove("has");
		part.put.textContent = "Steer media";
		chat.add(`<div class="mine"><small style="color:var(--a-amber)">“starting the pools takes 7 of the 9 minutes”<br>Where do the other two go?</small><br>Yes, do it. Keep the leak test as it is.</div>`);
		await clock.wait(900);
		await write(clock, [chat], "They go to decoding: the fixtures are 40 megapixel photos. I will shrink those too.");
		await clock.wait(2400);
	}],
	["Split", "Drag a session or a terminal to an edge. Its half shows before you let go.", async (clock, mac) => {
		mac.reset();
		earlier(mac.chat);
		mac.pills({ edits: false });
		await clock.wait(500);
		const zone = make(`<div class="zone"></div>`);
		mac.parts.append(zone);
		const carry = async (id, target, x, y, box) => {
			const row = mac.list.row(id);
			await mac.point(clock, row, 0.35, 0.5);
			const ghost = mac.pop(`<div class="drag">${$(".tile", row).outerHTML}${id}</div>`);
			$(".tile", ghost).style.setProperty("--hue", row.style.getPropertyValue("--hue"));
			ghost.style.transform = mac.place(row, 0.35, 0.3);
			row.classList.add("is-lifted");
			await clock.wait(60);
			ghost.style.transform = mac.place(target, x, y - 0.03);
			setTimeout(() => (zone.style.cssText = box, zone.classList.add("show")), still ? 0 : 420);
			await mac.point(clock, target, x, y);
			await clock.wait(520);
			ghost.remove();
			row.classList.remove("is-lifted");
			zone.classList.remove("show");
			mac.parts.classList.add("many");
		};
		await carry("storefront", mac.parts, 0.78, 0.45, "left:auto;width:46%");
		const stack = make(`<div class="stack"></div>`);
		mac.parts.append(stack);
		const second = mac.addPart("storefront", { hue: "gold", tile: "🧾" }, stack);
		mac.list.set("storefront", { group: "ready" });
		second.chat.mine("Rename the billing module to payments.");
		second.chat.said("Done. **14 files** changed, and every test passes.");
		second.chat.said("`billing/` is `payments/` now", { isItem: true });
		second.chat.said("the old imports still work for one release", { isItem: true });
		await clock.wait(900);
		await carry("logs", stack, 0.5, 0.78, "left:auto;width:46%;top:52%");
		const logs = mac.addPart("logs", { hue: "teal", group: "terminals" }, stack);
		for (let at = 0; at < 16; at++) {
			const [verb, path] = [["GET", "/orders"], ["POST", "/charge"], ["GET", "/cart"]][at % 3];
			logs.shell.append(make(`<div><span class="t-q">14:07:${String(12 + at * 2).padStart(2, "0")}</span> shop ${verb === "POST" ? `<span class="t-a">${verb}</span>` : verb} ${path} <span class="t-g">200</span> <span class="t-q">${11 + ((at * 7) % 31)}ms</span></div>`));
			logs.shell.scrollTop = logs.shell.scrollHeight;
			await clock.wait(at < 5 ? 130 : 330);
		}
		await clock.wait(900);
	}],
	["Files", "A file the agent names opens beside the conversation: a PDF, code, a table or a picture. The folder it is in is one click further.", async (clock, mac) => {
		mac.reset();
		earlier(mac.chat);
		mac.pills({ edits: false });
		await clock.wait(500);
		await mac.send(clock, "Write the numbers up as a PDF.");
		const step = mac.chat.step("file", "Writing timings.pdf");
		await clock.wait(1100);
		step.done("", "Wrote timings.pdf");
		const { element: said } = mac.chat.said("Done: `timings.pdf` has every suite, before and after.");
		const name = $("code", said);
		name.classList.add("link");
		await clock.wait(900);
		await mac.click(clock, name);
		mac.parts.classList.add("many");
		const head = (file, icons) => `<div class="cap"><span class="tile" style="--hue:${HUES.red}">${file[0].toUpperCase()}</span><b>${file}</b>${icon("x")}</div><div class="path"><span>~/media/</span><b>${icons}</b></div>`;
		const part = make(`<div class="part"></div>`);
		mac.parts.append(part);
		const suites = [["Suite", "Before", "After"], ["media", "9:02", "1:51"], ["upload", "4:00", "0:50"], ["leak", "0:40", "0:40"]];
		const show = html => ((part.innerHTML = html), part.lastElementChild.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: still ? 0 : 260 }));
		show(`${head("timings.pdf", "timings.pdf")}<div class="desk-of"><div class="paper"><b>Faster media tests</b><p>Every test file started its own worker pool.<br>One shared pool does the same work.</p><table>${suites.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join("")}</tr>`).join("")}</table></div><div class="paper"><b>What is left</b><p>The upload suite still starts a browser for each file.</p></div></div>`);
		await clock.wait(3000);
		await mac.click(clock, $(".path span", part));
		const files = [["docs", ""], ["packages", ""], ["pool.ts", "702 bytes"], ["README.md", "3.9 KB"], ["timings.csv", "96 bytes"], ["timings.pdf", "18 KB"]];
		show(`${head("media", "")}<div class="folder">${files.map(([file, size]) => `<div class="${size ? "" : "dir"} ${file === "timings.pdf" ? "on" : ""}">${icon(size ? "file" : "folder")}<span>${file}</span><em>${size}</em></div>`).join("")}</div>`);
		await clock.wait(3200);
	}],
	["Agents", "What the subagents do, the to-dos and what the session has cost so far, beside the conversation.", async (clock, mac) => {
		mac.reset();
		earlier(mac.chat);
		mac.chat.mine("Yes, do it. Keep the old behaviour for the leak test.");
		mac.pills({ working: 3, done: 1, now: "Find what starts the pools" });
		const look = make(`<div class="look"><div>
			<h4>Model</h4><div><b>Opus 5.6</b> <span class="t-q">thinks high</span></div><div class="meter"><i style="width:41%"></i></div>
			<h4>Agents <span class="count">3 working</span></h4>
			${[["timer", "CiTimings", "#ffb347", "Reading the last 20 runs"], ["finder", "PoolFinder", "#e08bf2", "Search for createPool in every test"], ["shrinker", "FixtureShrinker", "#22cfc9", "Shrink the fixtures"]].map(([who, name, color, does]) => `<div class="agent">${FACES[who]}<b style="color:${color}">${name}</b><span></span><p>${does}</p></div>`).join("")}
			<h4>To-dos <span class="todos">1 of 5 done</span></h4>
			${["Time each test file", "Find what starts the pools", "Move the suite to one shared pool", "Run the whole suite twice", "Compare the timings"].map((task, at) => `<div class="todo ${at ? "" : "done"}">${icon(at ? "ring" : "check")}${task}</div>`).join("")}
			</div></div>`);
		mac.parts.append(look);
		await clock.wait(500);
		await mac.click(clock, $$(".bar .i", mac.root).at(-1));
		look.classList.add("open");
		await clock.wait(1000);
		const [agents, todos] = [$$(".agent", look), $$(".todo", look)];
		const end = (at, does) => {
			$("span", agents[at]).innerHTML = icon("check");
			$("p", agents[at]).textContent = does;
		};
		const tick = (at, now) => {
			todos[at].classList.add("done");
			$(".i", todos[at]).outerHTML = icon("check");
			$(".todos", look).textContent = `${at + 1} of 5 done`;
			mac.pills({ working: at === 1 ? 2 : 1, done: at + 1, now });
		};
		$("p", agents[1]).textContent = "bash: grep -rn createPool test";
		await clock.wait(1200);
		end(1, "4 files start a pool of their own");
		$(".count", look).textContent = "2 of 3 working";
		tick(1, "Move the suite to one shared pool");
		await clock.wait(700);
		await write(clock, [mac.chat], "PoolFinder found **four files** that start a pool. I am moving them to the shared one.");
		end(2, "Fixtures are 12 times smaller");
		$(".count", look).textContent = "1 of 3 working";
		tick(2, "Run the whole suite twice");
		await clock.wait(2600);
	}],
	["New", "The projects you use most are one key away. Start a session or a plain terminal in any folder.", async (clock, mac) => {
		mac.reset();
		earlier(mac.chat);
		mac.pills();
		await clock.wait(500);
		await mac.click(clock, $(".new", mac.root), 0.3);
		const panel = mac.pop(`<div class="pop start"><div class="tiles">${[["🏎️", "media", "green"], ["🧾", "storefront", "gold"], ["🧊", "mist", "violet"], ["📋", "lists", "blue"], ["💶", "budget", "teal"]].map(([tile, name, hue], at) => `<div data-name="${name}"><span class="tile" style="--hue:${HUES[hue]}">${tile}</span>${name}<kbd>⌘${at + 1}</kbd></div>`).join("")}</div>
			<div class="kinds"><div class="on"><b>Session</b><small>omp works in the folder</small></div><div><b>Terminal</b><small>a shell in tmux, in the folder</small></div></div>
			<div class="where">~/media</div><small>Recent folders: ~/storefront, ~/src/omoi, ~/mist</small></div>`);
		await clock.wait(800);
		const mist = $("[data-name=mist]", panel);
		await mac.point(clock, mist);
		mist.classList.add("hot");
		$(".where", panel).textContent = "~/mist";
		await clock.wait(500);
		await mac.click(clock, mist);
		await mac.shut(clock, panel);
		mac.list.set("mist", { tile: "🧊", hue: "violet", group: "ready", line: "~/mist", age: "now" });
		mac.list.open("mist");
		mac.title("mist", "2%");
		mac.parts.replaceChildren();
		mac.part = mac.addPart("mist", { hue: "violet", tile: "🧊" }, mac.parts);
		await clock.wait(600);
		await mac.send(clock, "Compare the last three schedules and start the best one.");
		mac.list.set("mist", { group: "working", line: "Reading runs/" });
		const step = mac.part.chat.step("term", "ls runs | tail -3");
		await clock.wait(1500);
		step.done();
		await write(clock, [mac.part.chat], "Three runs, all to epoch 40. I am comparing their losses.");
		await clock.wait(2000);
	}],
	["Replies", "A session that answered you moves up and says so once, on every device.", async (clock, mac) => {
		mac.reset(sessions().map(item => (item.id === "storefront" ? { ...item, group: "ready" } : item)));
		earlier(mac.chat);
		mac.pills();
		await clock.wait(1300);
		mac.list.set("trains", { group: "replied", line: "The five-day pass is cheaper by 4,200 yen", age: "now" });
		const toast = mac.pop(`<div class="pop toast"><span class="tile" style="--hue:${HUES.blue}">🚄</span><b>trains <em>replied</em></b><p>The five-day pass is cheaper by 4,200 yen</p></div>`);
		await clock.wait(1500);
		await mac.click(clock, toast);
		await mac.shut(clock, toast);
		mac.list.set("trains", { group: "ready" });
		mac.list.open("trains");
		mac.title("trains", "18% · $0.96");
		mac.parts.replaceChildren();
		const part = mac.addPart("trains", { hue: "blue", tile: "🚄" }, mac.parts);
		part.chat.mine("Which pass is cheaper for Tokyo, Kanazawa and Kyoto in five days?");
		part.chat.step("file", "Searched the web 3 times, read 6 pages", false).done();
		part.chat.said("The **five-day pass** is cheaper by 4,200 yen, if you take the train to Kanazawa on the first day.");
		await clock.wait(3200);
	}],
	["Computers", "Change to another computer from the top of the list. Each has its own sessions and accounts.", async (clock, mac) => {
		mac.reset();
		earlier(mac.chat);
		mac.pills();
		await clock.wait(500);
		await mac.click(clock, $(".host", mac.root), 0.4);
		const menu = mac.pop(`<div class="pop hosts"><div>${icon("check")}workstation<small>8 sessions</small></div><div class="to">${icon("ring")}buildbox<small>2 sessions</small></div><div>${icon("ring")}this Mac<small>1 session</small></div><div class="add">${icon("plus")}Add a computer</div></div>`);
		await clock.wait(700);
		const to = $(".to", menu);
		await mac.point(clock, to, 0.4);
		to.classList.add("hot");
		await clock.wait(350);
		await mac.click(clock, to, 0.4);
		await mac.shut(clock, menu);
		const pointer = mac.pointer;
		mac.reset([
			{ id: "nightly", tile: "🌙", hue: "violet", group: "working", line: "Building the arm64 image", age: "11m" },
			{ id: "cache", tile: "📦", hue: "gold", group: "ready", line: "Why the cache misses", age: "3h" },
			{ id: "build", hue: "teal", group: "terminals", line: "docker logs -f", age: "11m" },
		], "nightly");
		mac.root.append((mac.pointer = pointer));
		$(".host span", mac.root).textContent = "buildbox";
		mac.title("nightly", "9% · $0.31");
		mac.chat.mine("Build the images for both architectures and tell me the sizes.");
		const step = mac.chat.step("term", "docker buildx build --platform linux/arm64 .");
		await clock.wait(1600);
		step.done();
		await write(clock, [mac.chat], "**amd64** is 184 MB. arm64 is still building.");
		await clock.wait(2400);
	}],
	["Accounts", "Add an account, or say which one goes first. The bars are what is left.", async (clock, mac) => {
		mac.reset();
		earlier(mac.chat);
		mac.pills();
		await clock.wait(400);
		await mac.click(clock, $(".limits", mac.root), 0.5);
		const account = (name, isOn, five, week) => `<div class="acct ${isOn ? "on" : ""}">${icon(isOn ? "check" : "ring")}<b>${name}</b><span class="use">${isOn ? "in use" : "Use first"}</span><div class="bars"><span>5 hours</span><div class="meter ${five < 10 ? "out" : ""}"><i style="width:${five}%"></i></div><span class="${five < 10 ? "out" : ""}">${five}%</span><span>Week</span><div class="meter"><i style="width:${week}%"></i></div><span>${week}%</span></div></div>`;
		const sheet = mac.pop(`<div class="pop sheet"><h4>Claude</h4>${account("ana@example.com", true, 6, 72)}${account("studio@example.com", false, 94, 88)}<div class="acct"><span class="use">${icon("plus")}</span><span class="use">Add account</span></div></div>`);
		await clock.wait(1500);
		const [first, second] = $$(".acct", sheet);
		await mac.click(clock, $(".use", second));
		for (const [row, isOn] of [[first, false], [second, true]]) {
			row.classList.toggle("on", isOn);
			$(".i", row).outerHTML = icon(isOn ? "check" : "ring");
			$(".use", row).textContent = isOn ? "in use" : "Use first";
		}
		$(".limits .meter i", mac.root).style.width = "94%";
		$(".limits span:nth-child(3)", mac.root).textContent = "94%";
		await clock.wait(2800);
	}],
];

/** One window, three agents: Codex is started, Claude Code is answered, and what agy changed is opened. */
const withAgents = root => {
	const mac = new Mac(root);
	const says = $("#agents-says");
	const show = (id, about) => {
		const item = mac.list.items.find(item => item.id === id);
		mac.list.open(id);
		mac.title(id, about);
		mac.parts.replaceChildren();
		mac.part = mac.addPart(id, item, mac.parts);
		return mac.part.chat;
	};
	return async clock => {
		mac.reset([
			{ id: "media", tile: "🏎️", hue: "green", group: "ready", line: "The suite takes 1 minute 54 now", age: "9m" },
			{ id: "checkout", tile: "💳", hue: "amber", group: "ready", line: "Plan the order migration", age: "26m", agent: "claude", model: "Opus 5.6" },
			{ id: "trains", tile: "🚄", hue: "blue", group: "working", line: "Editing fares.ts", age: "3m", agent: "agy", model: "Gemini 3.5 Pro" },
			{ id: "budget", tile: "💶", hue: "teal", group: "ready", line: "Move the trip sheet to euros", age: "2h", agent: "pi" },
		]);
		earlier(mac.chat);
		says.textContent = "New: choose an agent and a folder.";
		await clock.wait(900);
		await mac.click(clock, $(".new", root), 0.3);
		const panel = mac.pop(`<div class="pop start"><div class="whom"><span class="on">Omoi Agent</span>${Object.keys(AGENTS).map(id => `<span data-agent="${id}">${signOf(id)}${AGENTS[id][0]}</span>`).join("")}</div>
			<div class="tiles">${[["🏎️", "media", "green"], ["🧾", "storefront", "gold"], ["🧊", "mist", "violet"]].map(([tile, name, hue], at) => `<div data-name="${name}"><span class="tile" style="--hue:${HUES[hue]}">${tile}</span>${name}<kbd>⌘${at + 1}</kbd></div>`).join("")}</div></div>`);
		await clock.wait(700);
		const codex = $("[data-agent=codex]", panel);
		await mac.click(clock, codex);
		$(".on", panel).classList.remove("on");
		codex.classList.add("on");
		await clock.wait(450);
		const shop = $("[data-name=storefront]", panel);
		await mac.point(clock, shop);
		shop.classList.add("hot");
		await mac.click(clock, shop);
		await mac.shut(clock, panel);
		mac.list.set("storefront", { tile: "🧾", hue: "gold", group: "ready", line: "~/storefront", age: "now", agent: "codex", model: "GPT-6.1 Sol" });
		const chat = show("storefront", "2%");
		says.textContent = "Codex works in the folder. Its commands, edits and words come as they always do in Omoi.";
		await clock.wait(500);
		await mac.send(clock, "The cart total is wrong when two coupons apply. Fix it.");
		mac.list.set("storefront", { group: "working", line: "Reading cart.ts" });
		const read = chat.step("file", "Reading cart.ts");
		await clock.wait(1000);
		read.done("", "Read cart.ts");
		const edit = chat.step("pen", "Editing cart.ts");
		await clock.wait(900);
		edit.done(`<span class="plus">+4</span><span class="minus">−2</span>`, "Edited cart.ts");
		await write(clock, [chat], "The second coupon was taken off the full price, not off what the first one left. Both orders give **the same total** now.");
		mac.list.set("storefront", { group: "ready", line: "Both orders give the same total now" });
		await clock.wait(500);
		mac.list.set("checkout", { group: "needs", line: "Which orders should the migration cover?", age: "now" });
		says.textContent = "Claude Code asks. You answer with a click, or on the iPhone.";
		await clock.wait(900);
		await mac.click(clock, mac.list.row("checkout"), 0.35);
		const plan = show("checkout", "23% · $0.84");
		plan.mine("Plan the order migration. Ask me what you cannot know.");
		plan.step("file", "Read 9 files", false).done();
		const asks = plan.ask("Which orders should the migration cover?", [["Only open orders", "312 rows, done in a minute"], ["Every order", "1.4 million rows, runs over night"]]);
		await clock.wait(1000);
		await mac.click(clock, asks.options[0], 0.3);
		asks.answer(0);
		mac.list.set("checkout", { group: "working", line: "Writing the migration" });
		await write(clock, [plan], "Open orders only. I am writing the migration, and a check that compares the counts.");
		await clock.wait(900);
		mac.list.set("trains", { group: "replied", line: "Fares are cached for an hour", age: "now" });
		says.textContent = "agy is done. What it changed opens with a click.";
		await clock.wait(700);
		await mac.click(clock, mac.list.row("trains"), 0.35);
		mac.list.set("trains", { group: "ready" });
		const fares = show("trains", "11%");
		fares.mine("Do not ask the fare service twice for the same trip.");
		const changed = fares.step("pen", "Edited fares.ts", false);
		changed.done(`<span class="plus">+1</span><span class="minus">−1</span>`);
		const inside = fares.add(`<div class="folded"><div><div class="diff"><div class="file">src/fares.ts</div><div class="del">-  return fetchFare(trip);</div><div class="add">+  return fareCache.get(trip, () => fetchFare(trip));</div><div>   }</div></div></div></div>`);
		fares.said("Fares are cached for an hour. The same trip is asked for **once**.");
		await clock.wait(800);
		await mac.click(clock, changed.element, 0.12);
		changed.element.classList.add("unfolded");
		inside.classList.add("open");
		await clock.wait(3200);
	};
};

/** The window goes through its chapters by itself; a click on one begins there. */
function tour(root, buttons) {
	const mac = new Mac(root).reset();
	earlier(mac.chat);
	mac.pills();
	const says = $("#desk-says");
	buttons.append(...TOUR.map(([name]) => make(`<button type="button">${name}<i></i></button>`)));
	const all = $$("button", buttons);
	let clock;
	let at = 0;
	const lasts = TOUR.map(() => 11_000);
	const run = async mine => {
		try {
			for (; ; at = (at + 1) % TOUR.length) {
				all.forEach((button, index) => button.setAttribute("aria-current", String(index === at)));
				says.textContent = TOUR[at][1];
				buttons.scrollTo({ left: all[at].offsetLeft - buttons.offsetLeft - 20, behavior: still ? "auto" : "smooth" });
				const bar = $("i", all[at]);
				const progress = still ? undefined : bar.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], { duration: lasts[at] });
				if (paused) progress?.pause();
				const began = performance.now();
				try {
					await TOUR[at][2](mine, mac);
				} finally {
					progress?.cancel();
				}
				lasts[at] = performance.now() - began;
				if (still) return;
			}
		} catch (error) {
			if (!(error instanceof Left)) throw error;
		}
	};
	const begin = () => {
		if (clock) clock.isLive = false;
		run((clock = new Clock()));
	};
	all.forEach((button, index) =>
		button.addEventListener("click", () => {
			at = index;
			begin();
		}),
	);
	new IntersectionObserver(([entry]) => {
		if (entry.isIntersecting && !clock) begin();
		else if (!entry.isIntersecting && clock && !still) {
			clock.isLive = false;
			clock = undefined;
		}
	}).observe(root);
}

// ─── The iPhone ─────────────────────────────────────────────────────────────

class Phone {
	constructor(root) {
		this.root = root;
	}
	isle(count = 4) {
		return `<div class="isle"><span class="faces">${FACES.finder}${FACES.timer}</span><span>${count}<i class="at"></i></span></div>`;
	}
	/** A conversation, as the app shows one. */
	conversation(name, topic, hue = "green") {
		this.root.style.setProperty("--glow", HUES[hue]);
		this.root.innerHTML = `${this.isle()}<div class="head"><div class="go-back">${icon("back")}<span><span class="name">${name}</span><small>${topic}</small></span></div><span>Opus 5.6<small style="color:var(--a-magenta)">high</small></span></div>
			<div class="chat"></div><div class="pills"></div><div class="field">${icon("plus", "go")}<span class="put">Message</span>${icon("mic", "mic")}<span class="round">${icon("up")}</span></div>`;
		this.chat = new Chat($(".chat", this.root));
		this.put = $(".put", this.root);
		return this;
	}
	pills(done, of, now) {
		$(".pills", this.root).innerHTML = `<div class="pill first"><i class="ring" style="--part:${(100 * done) / of}%"></i><b>${done}/${of}</b><span>${now}</span></div><div class="pill"><span class="plus">+18</span><span class="minus">−6</span></div>`;
	}
	working(isWorking) {
		const round = $(".round", this.root);
		round.classList.toggle("halt-it", isWorking);
		round.innerHTML = isWorking ? "<i></i>" : icon("up");
	}
	async tap(clock, target, x = 0.5, y = 0.5) {
		let dot = $(".tapdot", this.root);
		const [to, own] = [target.getBoundingClientRect(), this.root.getBoundingClientRect()];
		const place = `translate(${to.left - own.left - this.root.clientLeft + to.width * x}px,${to.top - own.top - this.root.clientTop + to.height * y}px)`;
		if (!dot) {
			dot = make(`<div class="tapdot"></div>`);
			dot.style.transform = `translate(${own.width * 0.7}px,${own.height * 0.8}px)`;
			this.root.append(dot);
			await clock.wait(60);
		}
		dot.classList.add("show");
		dot.style.transform = place;
		await clock.wait(680);
		dot.classList.add("press");
		await clock.wait(170);
		dot.classList.remove("press", "show");
	}
}

const card = (tone, item, line, more = "") =>
	`<div class="crd rise" style="--tone:var(--a-${tone});--when:var(--a-${tone === "line" ? "faint" : tone})"><div class="who"><span class="tile" style="--hue:${HUES[item.hue]}">${item.tile}</span><b>${item.id}</b><time>${item.age}</time>${line}</div>${more}</div>`;

function answering(root) {
	const phone = new Phone(root);
	const [checkout, storefront, media, trains, budget] = sessions();
	const draw = (asks, replied) => {
		root.style.setProperty("--glow", asks ? HUES.amber : HUES.blue);
		root.innerHTML = `${phone.isle(asks ? 3 : 4)}<div class="head"><span>workstation<small>live</small></span><span>8<small>sessions</small></span></div><div class="ph-list">
			${asks ? `<h5 class="needs">Needs you<i>1</i></h5>${card("amber", checkout, `<p class="tone">asks you</p>`, `<h6>Which orders should the migration cover?</h6><div class="opt">Recent<small>the last two years only</small></div><div class="opt">All<small>everything, in one night</small></div><div class="opt">Two steps<small>recent now, the rest at the weekend</small></div><p class="own">Write my own answer</p>`)}` : ""}
			${replied ? `<h5>Replied<i>1</i></h5>${card("accent", storefront, `<p>${storefront.line}</p>`)}` : ""}
			<h5>Working<i>${asks ? 2 : 3}</i></h5>${asks ? "" : card("line", { ...checkout, age: "now" }, "<p>Moving the recent orders</p>")}${card("line", media, `<p>${media.line}</p>`)}${card("line", trains, `<p>${trains.line}</p>`)}
			<h5>Ready<i>1</i></h5>${card("line", budget, `<p>${budget.line}</p>`)}</div>
			<div class="tabs"><div class="on">Sessions</div><div>Usage</div><div>Settings</div></div>`;
	};
	draw(true, false);
	return async clock => {
		draw(true, false);
		await clock.wait(1900);
		const options = $$(".opt", root);
		await phone.tap(clock, options[2], 0.4);
		options[2].classList.add("taken");
		await clock.wait(900);
		draw(false, false);
		await clock.wait(1900);
		draw(false, true);
		await clock.wait(2800);
	};
}

function dictating(root) {
	const phone = new Phone(root);
	const begin = () => {
		phone.conversation("media", "Speed up the media tests");
		phone.chat.said("Every test starts its own `sharp` worker pool, and starting the pools takes **7 of the 9 minutes**.");
		phone.chat.said("Shall I move them to one shared pool?");
	};
	begin();
	return async clock => {
		begin();
		await clock.wait(1000);
		await phone.tap(clock, $(".mic", root));
		const field = $(".field", root);
		field.classList.add("tall");
		$(".mic", root).outerHTML = `<span class="waves mic">${"<i></i>".repeat(9)}</span>`;
		phone.put.classList.add("has");
		phone.put.textContent = "";
		for (const word of "Yes, do it, but keep the leak test as it is. It counts live workers.".split(/(?<= )/)) {
			phone.put.textContent += word;
			await clock.wait(190);
		}
		await clock.wait(500);
		const said = phone.put.textContent;
		await phone.tap(clock, $(".round", root));
		phone.chat.mine(said);
		field.classList.remove("tall");
		$(".mic", root).outerHTML = icon("mic", "mic");
		phone.put.classList.remove("has");
		phone.put.textContent = "Steer this session";
		phone.working(true);
		phone.pills(2, 5, "Move the suite to one pool");
		await clock.wait(600);
		phone.chat.think("Keeping the leak test apart", "It needs a pool of its own.");
		await clock.wait(900);
		await write(clock, [phone.chat], "The leak test keeps a pool of its own. Everything else moves to the shared one.");
		const step = phone.chat.step("term", "bun test");
		await clock.wait(1700);
		step.done(`<span class="plus">42 pass</span>`);
		phone.pills(4, 5, "Compare the timings");
		phone.working(false);
		await write(clock, [phone.chat], "All 42 tests pass, in **1 minute 54**.");
		await clock.wait(2600);
	};
}

function typing(root) {
	const phone = new Phone(root);
	const keys = row => `<div>${[...row].map(key => `<kbd data-key="${key}">${key}</kbd>`).join("")}</div>`;
	const begin = () => {
		root.style.setProperty("--glow", "transparent");
		root.innerHTML = `${phone.isle()}<div class="head"><div class="go-back">${icon("back")}<span><span class="name" style="--hue:var(--a-magenta)">shop</span><small>~/shop</small></span></div><span></span></div><div class="pt"></div>
			<div class="krow">${["esc", "tab", "ctrl", "alt", "←", "↑", "↓", "→"].map(key => `<kbd data-key="${key}">${key}</kbd>`).join("")}</div>
			<div class="board">${keys("qwertyuiop")}${keys("asdfghjkl")}<div><kbd class="wide">⇧</kbd>${[..."zxcvbnm"].map(key => `<kbd data-key="${key}">${key}</kbd>`).join("")}<kbd class="wide">⌫</kbd></div><div><kbd class="wide">123</kbd><kbd class="space" data-key=" ">&nbsp;</kbd><kbd class="wide" data-key="⏎">⏎</kbd></div></div>`;
		$(".pt", root).append(make(`<div><b class="t-g">ana@workstation</b> <span class="t-b">~/shop</span> $ <span class="cmdline caret"></span></div>`));
	};
	begin();
	const hit = async (clock, key, takes = 105) => {
		const found = $(`[data-key="${CSS.escape(key)}"]`, root);
		found?.classList.add("hit");
		await clock.wait(takes);
		found?.classList.remove("hit");
	};
	return async clock => {
		begin();
		const out = $(".pt", root);
		const enter = async text => {
			const line = $$(".cmdline", out).at(-1);
			for (const letter of text) {
				line.textContent += letter;
				await hit(clock, letter);
				await clock.wait(35);
			}
			await hit(clock, "⏎", 180);
			line.classList.remove("caret");
		};
		const prompt = () => out.append(make(`<div><b class="t-g">ana@workstation</b> <span class="t-b">~/shop</span> $ <span class="cmdline caret"></span></div>`));
		await clock.wait(800);
		await enter("git status");
		for (const line of [`On branch <span class="t-a">payments</span>`, `<span class="t-r">  modified: src/payments/client.ts</span>`, `<span class="t-r">  modified: src/orders/charge.ts</span>`]) out.append(make(`<div>${line}</div>`));
		prompt();
		await clock.wait(900);
		await enter("bun dev");
		await clock.wait(400);
		out.append(make(`<div><span class="t-g">➜</span> shop on http://localhost:3000</div>`));
		for (let at = 0; at < 4; at++) {
			await clock.wait(430);
			out.append(make(`<div><span class="t-q">14:07:${31 + at}</span> GET /orders <span class="t-g">200</span></div>`));
		}
		await clock.wait(500);
		await hit(clock, "ctrl", 420);
		await hit(clock, "c", 200);
		out.append(make(`<div class="t-q">^C</div>`));
		prompt();
		await clock.wait(1900);
	};
}

function looking(root) {
	const phone = new Phone(root);
	const draw = shares => {
		root.style.setProperty("--glow", "transparent");
		const account = (name, isOn, bars) =>
			`<div class="acct ${isOn ? "on" : ""}">${icon(isOn ? "check" : "ring")}<b>${name}</b><small>${isOn ? "in use" : ""}</small><div class="bars">${bars.map(([what, share]) => `<span>${what}</span><div class="meter ${share < 25 ? "low" : ""}"><i style="width:${shares ? share : 0}%"></i></div><span>${share}%</span>`).join("")}</div></div>`;
		root.innerHTML = `${phone.isle()}<div class="head"></div><div class="use"><h6>Usage</h6><b class="t-q">Claude</b>${account("ana@example.com", true, [["5 hours", 64], ["Week", 72]])}${account("studio@example.com", false, [["5 hours", 100], ["Week", 18]])}<b class="t-q" style="display:block;margin-top:1.1em">ChatGPT</b>${account("ana@example.com", true, [["5 hours", 88], ["Week", 93]])}<b class="t-q" style="display:block;margin-top:1.1em">Gemini</b>${account("ana@example.com", true, [["Neon", 86], ["Opus", 57]])}</div>
			<div class="tabs"><div>Sessions</div><div class="on">Usage</div><div>Settings</div></div>`;
	};
	draw(true);
	return async clock => {
		draw(still);
		await clock.wait(350);
		const bars = $$(".meter i", root);
		for (const [at, share] of [64, 72, 100, 18, 88, 93, 86, 57].entries()) {
			bars[at].style.width = `${share}%`;
			await clock.wait(110);
		}
		await clock.wait(6500);
	};
}

// ─── Terminals ──────────────────────────────────────────────────────────────

const statusLine = (isWorking, { time = "24s", folder = "~/media", share = 41 } = {}) =>
	`<div class="tline ${isWorking ? "" : "idle"}" style="--share:${share}%"><span class="sp"></span>${isWorking ? `<span>${time}</span>` : ""}<span>Opus 5.6</span><span class="t-q">${folder}</span><i class="rule"></i><span>${share}%</span></div>`;

/** Home: the list, and beside it the window of the selected session. */
class Home {
	constructor(root) {
		this.root = root;
		this.says = $("#home-says");
	}
	boot() {
		this.root.innerHTML = `<div class="boot"><div>ana@laptop <span class="t-b">~</span> $ <span class="cmdline caret"></span></div></div><div class="pressed"></div>`;
		this.keys = $(".pressed", this.root);
	}
	open() {
		this.root.innerHTML = `<div class="hm"><div class="ts"><div class="brand"><b>◉ omoi</b><span>workstation</span></div><div class="nu"><span><i>+</i> New session</span><u>n</u></div><div class="list"></div><div class="keys">? keys</div></div><div class="tw"></div></div><div class="pressed"></div>`;
		this.keys = $(".pressed", this.root);
		this.window = $(".tw", this.root);
		this.list = new List($(".list", this.root), sessions(), true);
		this.show("checkout");
	}
	say(text) {
		this.says.innerHTML = rich(text);
	}
	async press(clock, ...keys) {
		this.keys.innerHTML = keys.map(key => `<kbd>${key}</kbd>`).join("");
		this.keys.classList.add("show");
		await clock.wait(520);
	}
	/** Shows the window of a session, as moving in the list does. */
	show(id) {
		this.list.open(id);
		const hue = HUES[this.list.items.find(item => item.id === id).hue];
		this.window.innerHTML = `<div class="tp" style="--hue:${hue}"><div class="tflow"></div></div>`;
		this.pane = $(".tp", this.window);
		this.chat = new TerminalChat($(".tflow", this.pane));
		HOME_WINDOWS[id]?.(this);
	}
	box(top, body, end = "", busy = false) {
		this.chat.add(`<div class="tbox ${busy ? "busy" : ""}" data-top="${top}" data-end="${end}">${body}</div>`);
	}
}

const HOME_WINDOWS = {
	checkout(home) {
		home.chat.mine("Move payments to the new provider. Nothing may be charged twice.");
		home.box("Edit src/payments/client.ts", `<div class="t-r">-  return post("/charges", { amount, chargeId });</div><div class="t-g">+  return post("/charges", { amount }, { "Idempotency-Key": order.id });</div>`, "+1 −1");
		home.box("", `<span class="run-it"></span><b>bun test payments</b><div class="t-g">24 pass</div>0 fail`, "48ms");
		home.chat.said("The new client sends the same key for every try of a charge, so **a repeated request cannot charge twice**. Old orders still carry the `chargeId` of the old provider, and refunds need it.");
		if (home.list.items.find(item => item.id === "checkout").group !== "needs") return;
		home.window.append(
			make(`<div class="tcard"><b class="q">Which orders should the migration cover?</b><p>There are 1.2 million orders older than two years. Moving them takes about four hours.</p><div><i>1</i>Recent: the last two years only</div><div><i>2</i>All: everything, in one night</div><div><i>3</i>Two steps: recent now, the rest at the weekend</div></div>`),
		);
	},
	media(home) {
		home.box("", `<span class="run-it"></span><b>./timings</b><div>test/resize.test.ts   41 s   pool 34 s</div><div>test/crop.test.ts     38 s   pool 33 s</div>`, "55ms");
		home.chat.said("Every test file starts its own worker pool, and starting the pools takes **7 of the 9 minutes**. One shared pool brings the suite to about two.");
		home.box("Edit test/resize.test.ts", `<div class="t-r">-  import { createPool, type Pool } from "../pool";</div><div class="t-g">+  import { sharedPool, type Pool } from "../pool";</div><div>   let pool: Pool;</div><div>   beforeAll(async () => {</div><div class="t-r">-    pool = await createPool(8);</div><div class="t-g">+    pool = await sharedPool();</div><div>   });</div>`, "+2 −3");
		home.box("", `<span class="run-it"></span><b>bun test</b>`, "23.0s", true);
		home.pane.append(make(statusLine(true)));
	},
	storefront(home) {
		home.chat.mine("Rename the billing module to payments.");
		home.chat.said("Done. **14 files** changed, and every test passes.");
		home.chat.said("`billing/` is `payments/` now", { isItem: true });
		home.chat.said("the old imports still work for one release", { isItem: true });
		home.pane.append(make(statusLine(false, { folder: "~/storefront", share: 63 })));
	},
	mist(home) {
		home.chat.said("Say what you want done, or `/resume` a saved session.");
		home.pane.append(make(statusLine(false, { folder: "~/mist", share: 2 })));
	},
};

function atHome(root) {
	const home = new Home(root);
	home.open();
	return async clock => {
		home.boot();
		home.say("Your sessions live in tmux on the computer. You can come from anywhere.");
		await clock.wait(700);
		await type(clock, $(".cmdline", root), "ssh workstation -t omoi", 44);
		await clock.wait(500);
		home.open();
		home.say("What needs you is at the top. A digit answers the question.");
		await clock.wait(2400);
		await home.press(clock, "3");
		$$(".tcard div", root)[2].classList.add("taken");
		await clock.wait(600);
		home.keys.classList.remove("show");
		home.list.set("checkout", { group: "working", line: "Moving the recent orders", age: "now" });
		$(".tcard", root).remove();
		home.chat.step("term", "<b>bun run migrate --since 2y</b>");
		home.pane.append(make(statusLine(true, { time: "1s", folder: "~/shop", share: 38 })));
		await write(clock, [home.chat], "The recent orders move now. The rest runs on Saturday at 02:00.");
		await clock.wait(700);

		home.say("Moving through the list shows every window as it is. Nothing changes in it.");
		for (const id of ["storefront", "media"]) {
			await home.press(clock, "↓");
			home.show(id);
			await clock.wait(1100);
		}
		home.say("`Enter` goes in. Your own tmux prefix and keys work there.");
		await home.press(clock, "Enter");
		home.pane.classList.add("at-work");
		await clock.wait(800);
		await home.press(clock, "Ctrl+B", "%");
		home.pane.classList.remove("at-work");
		const beside = make(`<div class="tp at-work" style="--hue:${HUES.green}"><div>ana@workstation <span class="t-b">~/media</span> $ <span class="cmdline caret"></span></div></div>`);
		home.window.append(beside);
		await clock.wait(700);
		home.keys.classList.remove("show");
		await type(clock, $(".cmdline", beside), "du -sh fixtures", 48);
		beside.append(make(`<div>312M    fixtures</div>`), make(`<div>ana@workstation <span class="t-b">~/media</span> $ <span class="caret"></span></div>`));
		await clock.wait(1500);

		home.say("`Ctrl+\\` goes between the window and the list.");
		await home.press(clock, "Ctrl+\\");
		beside.classList.remove("at-work");
		await clock.wait(900);
		home.say("`n` starts a session in a folder, `t` a terminal.");
		await home.press(clock, "n");
		const folders = make(`<div class="tnew"><p>New session in</p>${["~/media", "~/shop", "~/mist", "~/src/omoi"].map((folder, at) => `<div class="${at ? "" : "hot"}"><span>${folder}</span><small>${["now", "2m", "1h", "3d"][at]}</small></div>`).join("")}</div>`);
		root.append(folders);
		await clock.wait(500);
		for (let at = 1; at < 3; at++) {
			await home.press(clock, "↓");
			$$("div", folders).forEach((row, index) => row.classList.toggle("hot", index === at));
		}
		await home.press(clock, "Enter");
		folders.remove();
		home.list.set("mist", { tile: "🧊", hue: "violet", group: "ready", line: "~/mist", age: "now" });
		home.show("mist");
		await clock.wait(700);
		home.keys.classList.remove("show");
		home.say("An answer you have not read moves up, here and on your other devices.");
		home.list.set("media", { group: "replied", line: "42 tests pass, in 1 minute 54", age: "now" });
		await clock.wait(3600);
	};
}

// ─── One session on three screens ───────────────────────────────────────────

function together(stage) {
	const mac = new Mac($("[data-mac=hero]"));
	const phone = new Phone($("[data-phone=hero]"));
	const terminal = $("[data-term=hero]");
	const options = [["A pool of its own", "slower, counts what it counts today"], ["The shared one", "faster, needs a new way to count"]];
	let chats;
	let line;
	const begin = () => {
		mac.reset(sessions().map(item => (item.id === "media" ? { ...item, group: "ready", line: "Speed up the media tests", age: "now" } : item.id === "checkout" ? { ...item, group: "working", line: "Moving the recent orders" } : item)));
		phone.conversation("media", "Speed up the media tests");
		terminal.innerHTML = `<div class="cap-bar"><div class="lights"><i></i><i></i><i></i></div><span>omp ~/media</span></div><div class="tui"><div class="tflow"></div>${statusLine(false)}</div>`;
		line = $(".tline", terminal);
		chats = [mac.chat, phone.chat, new TerminalChat($(".tflow", terminal))];
	};
	const works = isWorking => {
		mac.list.set("media", isWorking ? { group: "working", line: "Reading pool.ts" } : { group: "replied", line: "The suite takes 1 minute 54 now" });
		phone.working(isWorking);
		phone.put.textContent = isWorking ? "Steer this session" : "Message";
		const fresh = make(statusLine(isWorking, { time: "3s" }));
		line.replaceWith(fresh);
		line = fresh;
	};
	const step = async (clock, kind, now, then, takes, more) => {
		const steps = chats.map(chat => chat.step(kind, now));
		await clock.wait(takes);
		for (const one of steps) one.done(more, then);
	};
	begin();
	return async clock => {
		begin();
		await clock.wait(900);
		const text = "The media tests take 9 minutes. Find out why and fix it.";
		await type(clock, mac.part.put, text, 30);
		await clock.wait(350);
		mac.part.put.classList.remove("has");
		mac.part.put.textContent = "Steer media";
		for (const chat of chats) chat.mine(text);
		works(true);
		await clock.wait(700);
		await step(clock, "file", "Reading pool.ts", "Ran 1 command, read 2 files", 1500);
		await write(clock, chats, "Every test starts its own `sharp` worker pool, and starting the pools takes **7 of the 9 minutes**.");
		await clock.wait(400);
		const asked = chats.map(chat => chat.ask("Which pool for the leak test?", options));
		mac.list.set("media", { group: "needs", line: "Which pool for the leak test?" });
		await clock.wait(1500);
		await phone.tap(clock, asked[1].options[0], 0.45);
		for (const one of asked) one.answer(0);
		mac.list.set("media", { group: "working", line: "Editing 4 files" });
		await clock.wait(800);
		await step(clock, "pen", "Editing 4 files", "Edited 4 files", 1300, `<span class="plus">+18</span><span class="minus">−6</span>`);
		await step(clock, "term", "bun test", "bun test", 1500, `<span class="plus">42 pass</span>`);
		await write(clock, chats, "The suite takes **1 minute 54** now. The leak test kept its own pool.");
		works(false);
		await clock.wait(4200);
	};
}

// ─── The agent's pictures ───────────────────────────────────────────────────

const PICS = {
	tools(root) {
		const work = [["Run a command", "Bash", "exec_command", "run_shell_command", "bash"], ["Change a file", "Edit", "apply_patch", "replace", "edit"], ["Search the web", "WebSearch", "web_search", "google_web_search", "web_search"]];
		root.innerHTML = `<div class="names"><span>Claude</span><code></code><span>Codex</span><code></code><span>Gemini</span><code></code><div class="ours"></div></div>`;
		const [names, ours] = [$$("code", root), $(".ours", root)];
		const show = ([what, claude, codex, gemini, own]) => {
			[claude, codex, gemini].forEach((name, at) => (names[at].textContent = name));
			ours.innerHTML = `${what}: Omoi's <code>${own}</code>`;
			if (!still) for (const element of [...names, ours]) element.animate([{ opacity: 0, transform: "translateX(-6px)" }, { opacity: 1, transform: "none" }], { duration: 320, easing: "ease-out" });
		};
		show(work[1]);
		return async clock => {
			for (const one of work) {
				show(one);
				await clock.wait(2300);
			}
		};
	},
	fork(root) {
		const at = index => 14 + index * 27;
		const draw = (main, kids) => {
			const beads = Array.from({ length: main }, (_, index) => `<circle class="bead ${index % 4 === 0 ? "me" : ""}" cx="${at(index)}" cy="52" r="6"/>`).join("");
			const child = Array.from({ length: kids }, (_, index) => `<circle class="bead ${index < 6 ? (index % 4 === 0 ? "me" : "") : "kid"}" cx="${at(index)}" cy="132" r="6" ${index < 6 ? 'opacity=".55"' : ""}/>`).join("");
			root.innerHTML = `<svg viewBox="0 0 300 180"><text x="8" y="26">the conversation</text><path class="wire" d="M8 52H${at(Math.max(main - 1, 0))}"/>${kids ? `<path class="wire" d="M${at(5)} 52V96Q${at(5)} 132 ${at(5) + 30} 132H${at(Math.max(kids - 1, 6))}M8 132H${at(5)}"/><text x="8" y="166">its fork: the same messages, then its own work</text>` : ""}${beads}${child}</svg>`;
		};
		draw(8, 10);
		return async clock => {
			for (let main = 1; main <= 6; main++) (draw(main, 0), await clock.wait(300));
			await clock.wait(400);
			for (let more = 6; more <= 10; more++) (draw(more, more), await clock.wait(more === 6 ? 900 : 520));
			await clock.wait(2300);
		};
	},
	fusion(root) {
		const notes = [[1, "Plan: one shared pool, the leak test apart"], [2, "4 files edited"], [2, "bun test: 42 pass"], [1, "Review: crop.test.ts still closes the pool"], [2, "Fixed, 42 pass"], [1, "Good."]];
		const begin = () => (root.innerHTML = `<div class="duo"><h6>Lead</h6><h6>Sidekick</h6></div>`);
		const add = ([column, text]) => $(".duo", root).append(make(`<div class="note ${column === 2 ? "b" : ""}" style="--c:${column}">${text}</div>`));
		begin();
		notes.slice(0, 4).forEach(add);
		return async clock => {
			begin();
			await clock.wait(400);
			for (const note of notes) {
				add(note);
				while ($(".duo", root).scrollHeight > $(".duo", root).clientHeight) $(".note", root).remove();
				await clock.wait(1150);
			}
			await clock.wait(1900);
		};
	},
	accounts(root) {
		const names = ["ana@", "studio@", "lab@"];
		root.innerHTML = `<div class="pot">${names.map(name => `<span class="who">${name}example.com</span><div class="meter"><i></i></div><em></em>`).join("")}<div class="log"></div></div>`;
		const [who, bars, shares] = [$$(".who", root), $$(".meter i", root), $$("em", root)];
		const draw = (left, on) => {
			left.forEach((share, at) => {
				bars[at].style.width = `${share}%`;
				bars[at].parentElement.className = `meter ${share < 3 ? "out" : share < 25 ? "low" : ""}`;
				shares[at].textContent = `${share}%`;
				who[at].classList.toggle("on", at === on);
			});
			$(".log", root).textContent = `The session goes on with ${names[on]}example.com`;
		};
		draw([0, 64, 100], 1);
		return async clock => {
			for (const [first, second, third, on] of [[46, 90, 100, 0], [21, 90, 100, 0], [0, 90, 100, 1], [0, 62, 100, 1], [0, 24, 100, 1], [0, 0, 100, 2], [0, 0, 81, 2]]) {
				draw([first, second, third], on);
				await clock.wait(1250);
			}
			await clock.wait(900);
		};
	},
	recover(root) {
		const lines = [`<span class="t-r">The computer restarted.</span>`, "$ omp --continue", `<span class="t-b">/recover</span>`, `<span class="t-g">✓</span> bash   bun run migrate   started again`, `<span class="t-g">✓</span> agent  PoolFinder        goes on`, `<span class="t-g">✓</span> agent  CiTimings         report delivered`];
		const begin = () => (root.innerHTML = `<div class="lines"></div>`);
		const add = line => $(".lines", root).append(make(`<div>${line}</div>`));
		begin();
		lines.forEach(add);
		return async clock => {
			begin();
			for (const line of lines) {
				add(line);
				await clock.wait(line.includes("✓") ? 620 : 1000);
			}
			await clock.wait(2600);
		};
	},
	reground(root) {
		const talk = [["me", "Nothing may be charged twice."], ["it", "I read the client and the orders."], ["it", "I changed 14 files."], ["me", "Leave refunds of old orders alone."], ["it", "I ran the payment tests."]];
		const begin = () => (root.innerHTML = `<div class="talk">${talk.map(([who, text]) => `<div class="${who}">${text}</div>`).join("")}</div>`);
		begin();
		return async clock => {
			begin();
			await clock.wait(1700);
			$$(".it", root).forEach(note => note.classList.add("away"));
			await clock.wait(900);
			const own = $(".talk", root);
			own.append(make(`<div class="it" style="color:var(--a-accent)">/reground</div>`));
			await clock.wait(700);
			for (const mine of $$(".me", root)) (mine.classList.add("lit"), await clock.wait(520));
			own.append(make(`<div class="it">Both hold. One refund test touched an old order: I took it back.</div>`));
			await clock.wait(3400);
		};
	},
};

// ─── How they connect ───────────────────────────────────────────────────────

function connect(root) {
	const ways = ["M192 92C360 92 420 92 610 92", "M192 92C390 92 420 262 610 262", "M192 262C390 262 420 92 610 92", "M192 262C360 262 420 262 610 262"];
	root.innerHTML = `<svg viewBox="0 0 800 340"><defs><linearGradient id="flow" gradientUnits="userSpaceOnUse" x1="190" y1="0" x2="610" y2="0"><stop stop-color="#ffc06a"/><stop offset=".5" stop-color="#ff6a5e"/><stop offset="1" stop-color="#8f5cf7"/></linearGradient></defs>
		${ways.map((way, at) => `<path class="way" d="${way}"/><path class="go" style="animation-delay:-${at * 0.7}s" d="${way}"/><path class="go back" style="animation-delay:-${at * 0.5 + 0.9}s" d="${way}"/>`).join("")}
		<rect class="dev" x="140" y="42" width="52" height="100" rx="13"/><rect x="156" y="50" width="20" height="5" rx="2.5" fill="var(--soft)"/><text x="78" y="88">iPhone</text><text class="sub" x="78" y="107">Tailscale</text>
		<rect class="dev" x="104" y="226" width="88" height="58" rx="7"/><path class="dev" d="M94 284h108l-7 9h-94z"/><text x="42" y="258">Mac, Linux</text><text class="sub" x="42" y="277">Tailscale, SSH</text>
		${[[92, "workstation", "8 sessions"], [262, "buildbox", "2 sessions"]].map(([y, name, what]) => `<rect class="dev" x="610" y="${y - 44}" width="54" height="88" rx="9"/><path d="M622 ${y - 26}h30M622 ${y - 15}h30" stroke="var(--line)" stroke-width="3" stroke-linecap="round"/><circle class="led" cx="637" cy="${y + 24}" r="4"/><text x="730" y="${y - 2}">${name}</text><text class="sub" x="730" y="${y + 17}">${what}</text>`).join("")}</svg>`;
}

// ─── The page ───────────────────────────────────────────────────────────────

const stage = $("#stage");
play(stage, together(stage));
play($("#home"), atHome($("[data-term=home]")));
tour($("[data-mac=tour]"), $("#chapters"));
play($("[data-mac=agents]"), withAgents($("[data-mac=agents]")));
for (const [name, scene] of Object.entries({ ask: answering, say: dictating, type: typing, usage: looking })) {
	const root = $(`[data-phone=${name}]`);
	play(root, scene(root));
}
for (const root of $$("[data-pic]")) play(root, PICS[root.dataset.pic](root));
connect($("#net"));

$("#pause").addEventListener("click", ({ currentTarget }) => {
	paused = !paused;
	currentTarget.textContent = paused ? "Play" : "Pause";
	currentTarget.setAttribute("aria-pressed", String(paused));
	document.body.classList.toggle("quiet", paused);
	for (const animation of document.getAnimations()) paused ? animation.pause() : animation.play();
});

for (const button of $$(".copy")) {
	button.addEventListener("click", async () => {
		const command = $(".cmd", button.parentElement);
		try {
			await navigator.clipboard.writeText(command.textContent);
			button.textContent = "Copied";
		} catch {
			getSelection().selectAllChildren(command);
			button.textContent = "Selected";
		}
		setTimeout(() => (button.textContent = "Copy"), 1800);
	});
}
