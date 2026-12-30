//! How the app looks: the omp theme of the computer as libadwaita's colors and the app's own tints, light or dark
//! as GNOME is, unless the owner chose otherwise.

use std::cell::RefCell;

use omoi_core::theme::{Rgb, Theme, Tint, own};

use crate::settings::{Mode, Settings};

thread_local! {
	static CURRENT: RefCell<Current> = RefCell::new(Current { theme: Theme::for_mode(None, true), provider: None });
}

struct Current {
	theme: &'static Theme,
	provider: Option<gtk::CssProvider>,
}

pub fn hex(rgb: Rgb) -> String {
	format!("#{rgb:06x}")
}

/// A tint of the theme on screen now, as `#rrggbb`.
pub fn color(tint: Tint) -> String {
	CURRENT.with(|current| hex(current.borrow().theme.get(tint)))
}

/// A tint of the theme on screen now.
pub fn rgb(tint: Tint) -> Rgb {
	CURRENT.with(|current| current.borrow().theme.get(tint))
}

/// Whether the theme on screen is a dark one.
pub fn is_dark() -> bool {
	CURRENT.with(|current| current.borrow().theme.is_dark)
}

pub fn rgba(rgb: Rgb, alpha: f32) -> gtk::gdk::RGBA {
	gtk::gdk::RGBA::new(((rgb >> 16) & 0xff) as f32 / 255.0, ((rgb >> 8) & 0xff) as f32 / 255.0, (rgb & 0xff) as f32 / 255.0, alpha)
}

/// The color a name always has, as on every client.
pub fn own_color(name: &str) -> String {
	color(own(name))
}

/// The style class that gives a name its color: `hue-magenta2`.
pub fn hue_class(name: &str) -> String {
	format!("hue-{}", own(name).name())
}

/// `a` moved toward `b` by `share`.
pub fn mix(a: Rgb, b: Rgb, share: f32) -> Rgb {
	let part = |shift: u32| {
		let (x, y) = (((a >> shift) & 0xff) as f32, ((b >> shift) & 0xff) as f32);
		((x + (y - x) * share).round() as u32) << shift
	};
	part(16) | part(8) | part(0)
}

/// Of two colors, the one that reads better on `background`, by the contrast of their light.
pub fn readable_on(background: Rgb, a: Rgb, b: Rgb) -> Rgb {
	let light = |color: Rgb| {
		let part = |shift: u32| {
			let value = ((color >> shift) & 0xff) as f32 / 255.0;
			if value <= 0.04045 { value / 12.92 } else { ((value + 0.055) / 1.055).powf(2.4) }
		};
		0.2126 * part(16) + 0.7152 * part(8) + 0.0722 * part(0)
	};
	let contrast = |color: Rgb| {
		let (x, y) = (light(color), light(background));
		(x.max(y) + 0.05) / (x.min(y) + 0.05)
	};
	if contrast(a) >= contrast(b) { a } else { b }
}

/// Applies the look the settings and the computer's themes ask for, and again whenever GNOME's style changes.
pub fn apply(settings: &Settings, computer_themes: (Option<String>, Option<String>)) {
	let manager = adw::StyleManager::default();
	manager.set_color_scheme(match settings.mode {
		Mode::System => adw::ColorScheme::Default,
		Mode::Dark => adw::ColorScheme::ForceDark,
		Mode::Light => adw::ColorScheme::ForceLight,
	});
	let dark = manager.is_dark();
	let name = if dark { settings.dark_theme.clone().or(computer_themes.0) } else { settings.light_theme.clone().or(computer_themes.1) };
	let theme = Theme::for_mode(name.as_deref(), dark);
	let css = style_sheet(theme, settings.system_accent);
	CURRENT.with(|current| {
		let mut current = current.borrow_mut();
		current.theme = theme;
		let display = gtk::gdk::Display::default().expect("a display");
		if let Some(old) = current.provider.take() {
			gtk::style_context_remove_provider_for_display(&display, &old);
		}
		let provider = gtk::CssProvider::new();
		provider.load_from_string(&css);
		gtk::style_context_add_provider_for_display(&display, &provider, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
		current.provider = Some(provider);
	});
}

/// The ground of the sidebar: between the page and a card, as in the pictures of the desktop app.
fn side(theme: &Theme) -> Rgb {
	mix(theme.get(Tint::Page), theme.get(Tint::Card), 0.55)
}

fn style_sheet(theme: &Theme, system_accent: bool) -> String {
	let get = |tint: Tint| hex(theme.get(tint));
	let mut css = String::from(":root {\n");
	for tint in Tint::ALL {
		css.push_str(&format!("  --{}: {};\n", tint.name(), get(tint)));
	}
	css.push_str(&format!("  --side: {};\n", hex(side(theme))));
	let ground = [
		("window-bg-color", get(Tint::Page)),
		("window-fg-color", get(Tint::Ink)),
		("view-bg-color", get(Tint::Page)),
		("view-fg-color", get(Tint::Ink)),
		("headerbar-bg-color", hex(side(theme))),
		("headerbar-fg-color", get(Tint::Ink)),
		("headerbar-backdrop-color", hex(side(theme))),
		("sidebar-bg-color", hex(side(theme))),
		("sidebar-fg-color", get(Tint::Ink)),
		("sidebar-backdrop-color", hex(side(theme))),
		("secondary-sidebar-bg-color", hex(side(theme))),
		("card-bg-color", get(Tint::Card)),
		("card-fg-color", get(Tint::Ink)),
		("dialog-bg-color", get(Tint::Card)),
		("dialog-fg-color", get(Tint::Ink)),
		("popover-bg-color", get(Tint::Raised)),
		("popover-fg-color", get(Tint::Ink)),
		("thumbnail-bg-color", get(Tint::Card)),
		("border-color", get(Tint::Line)),
		("destructive-bg-color", get(Tint::Bad)),
		("destructive-color", get(Tint::Bad)),
		("success-bg-color", get(Tint::Good)),
		("success-color", get(Tint::Good)),
		("warning-bg-color", get(Tint::Warning)),
		("warning-color", get(Tint::Warning)),
		("error-bg-color", get(Tint::Bad)),
		("error-color", get(Tint::Bad)),
	];
	for (name, value) in ground {
		css.push_str(&format!("  --{name}: {value};\n"));
	}
	if !system_accent {
		css.push_str(&format!("  --accent-bg-color: {};\n  --accent-color: {};\n", get(Tint::Accent), get(Tint::Accent)));
	}
	css.push_str("}\n");
	for tint in Tint::ALL {
		css.push_str(&format!(".hue-{0} {{ --hue: var(--{0}); }}\n.ink-{0} {{ color: var(--{0}); }}\n", tint.name()));
	}
	css.push_str(include_str!("style.css"));
	css
}
