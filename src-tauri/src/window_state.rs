//! Main window geometry: a first size that suits the screen, and the last size,
//! position and maximized state across restarts.
//!
//! The state is one small JSON file in the application data directory. It is
//! machine-local, so it stays out of SQLite and sync.
//!
//! Units. Monitors with different scale factors only share one coordinate space
//! in what this module calls desktop units: physical pixels on Windows, logical
//! points on macOS and Linux (GTK), where Tauri multiplies each value by the
//! scale of its own monitor. Positions are kept in desktop units and window
//! sizes in logical pixels, so neither depends on the monitor being restored to.
//!
//! Wayland does not let a client read or set its position; only the size and
//! the maximized state can come back there.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, WebviewWindow};

const FILE_NAME: &str = "window-state.json";
const FILE_LIMIT: u64 = 64 * 1024;
const VERSION: u32 = 1;
const SAVE_DELAY: Duration = Duration::from_millis(400);

/// `minWidth` and `minHeight` of the main window in `tauri.conf.json`.
const MIN_SIZE: (f64, f64) = (720.0, 560.0);
const FIRST_SIZE_LIMIT: (f64, f64) = (1600.0, 1000.0);
const FIRST_SIZE_RATIO: f64 = 0.8;
/// A window can only be dragged back by its title bar, so this much of the top
/// strip (logical pixels) has to be on a screen for a saved position to count.
const TITLE_HEIGHT: f64 = 40.0;
const TITLE_VISIBLE: (f64, f64) = (120.0, 24.0);
/// Anything larger is a damaged file rather than a desktop.
const COORDINATE_LIMIT: f64 = 100_000.0;

/// Desktop units per logical pixel are the monitor scale on Windows and 1 elsewhere.
const DESKTOP_IS_PHYSICAL: bool = cfg!(windows);

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn overlap(&self, other: &Rect) -> (f64, f64) {
        let width = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let height = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        (width.max(0.0), height.max(0.0))
    }
}

/// The work area of one monitor in desktop units.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Screen {
    area: Rect,
    /// Desktop units per logical pixel.
    scale: f64,
}

impl Screen {
    fn from_physical(area: Rect, factor: f64, desktop_is_physical: bool) -> Self {
        if desktop_is_physical {
            return Screen { area, scale: factor };
        }
        Screen {
            area: Rect {
                x: area.x / factor,
                y: area.y / factor,
                width: area.width / factor,
                height: area.height / factor,
            },
            scale: 1.0,
        }
    }

    /// The JSON round trip may change the last bits of a number.
    fn same(&self, other: &Screen) -> bool {
        let near = |a: f64, b: f64| (a - b).abs() < 0.5;
        near(self.area.x, other.area.x)
            && near(self.area.y, other.area.y)
            && near(self.area.width, other.area.width)
            && near(self.area.height, other.area.height)
            && (self.scale - other.scale).abs() < 0.001
    }
}

/// Position in desktop units, inner size in logical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Bounds {
    /// The outer window rectangle when it is shown on `screen`.
    fn outer(&self, frame: (f64, f64), screen: &Screen) -> Rect {
        Rect {
            x: self.x,
            y: self.y,
            width: (self.width + frame.0) * screen.scale,
            height: (self.height + frame.1) * screen.scale,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Saved {
    version: u32,
    /// The bounds to return to when the window is not maximized.
    bounds: Bounds,
    maximized: bool,
    /// The screens present when `bounds` was recorded.
    screens: Vec<Screen>,
}

impl Saved {
    fn valid(&self) -> bool {
        let Bounds { x, y, width, height } = self.bounds;
        self.version == VERSION
            && [x, y].iter().all(|value| value.abs() <= COORDINATE_LIMIT)
            && [width, height].iter().all(|value| *value > 0.0 && *value <= COORDINATE_LIMIT)
    }
}

/// The largest size up to `size` that fits `screen`, but never below the window minimum.
fn fit_size(size: (f64, f64), frame: (f64, f64), screen: &Screen) -> (f64, f64) {
    let room = |total: f64, frame: f64| (total / screen.scale - frame).floor();
    (
        size.0.min(room(screen.area.width, frame.0)).max(MIN_SIZE.0),
        size.1.min(room(screen.area.height, frame.1)).max(MIN_SIZE.1),
    )
}

/// A window that is larger than the screen starts at the screen origin.
fn centered(size: (f64, f64), frame: (f64, f64), screen: &Screen) -> Bounds {
    let (width, height) = fit_size(size, frame, screen);
    let bounds = Bounds { x: screen.area.x, y: screen.area.y, width, height };
    let outer = bounds.outer(frame, screen);
    Bounds {
        x: screen.area.x + ((screen.area.width - outer.width) / 2.0).max(0.0).floor(),
        y: screen.area.y + ((screen.area.height - outer.height) / 2.0).max(0.0).floor(),
        ..bounds
    }
}

fn first_bounds(frame: (f64, f64), screen: &Screen) -> Bounds {
    let part = |total: f64, limit: f64| (total / screen.scale * FIRST_SIZE_RATIO).floor().min(limit);
    let size = (
        part(screen.area.width, FIRST_SIZE_LIMIT.0),
        part(screen.area.height, FIRST_SIZE_LIMIT.1),
    );
    centered(size, frame, screen)
}

/// The screen that shows the most of the title bar, if enough of it is reachable.
fn reachable_screen<'a>(bounds: &Bounds, frame: (f64, f64), screens: &'a [Screen]) -> Option<&'a Screen> {
    screens
        .iter()
        .filter_map(|screen| {
            let title = Rect { height: TITLE_HEIGHT * screen.scale, ..bounds.outer(frame, screen) };
            let (width, height) = title.overlap(&screen.area);
            (width >= TITLE_VISIBLE.0 * screen.scale && height >= TITLE_VISIBLE.1 * screen.scale)
                .then_some((screen, width * height))
        })
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(screen, _)| screen)
}

fn same_screens(a: &[Screen], b: &[Screen]) -> bool {
    a.len() == b.len() && a.iter().all(|screen| b.iter().any(|other| screen.same(other)))
}

/// Where the window goes at startup. `frame` is the outer minus the inner size
/// in logical pixels. `None` means no screen is known and the default stays.
fn startup_bounds(
    saved: Option<&Saved>,
    screens: &[Screen],
    current: Option<Screen>,
    primary: Option<Screen>,
    frame: (f64, f64),
) -> Option<Bounds> {
    let first = screens.first().copied();
    let Some(saved) = saved else {
        return current.or(primary).or(first).map(|screen| first_bounds(frame, &screen));
    };
    let size = (saved.bounds.width.max(MIN_SIZE.0), saved.bounds.height.max(MIN_SIZE.1));
    let bounds = Bounds { width: size.0, height: size.1, ..saved.bounds };
    let Some(screen) = reachable_screen(&bounds, frame, screens) else {
        return primary.or(current).or(first).map(|screen| centered(size, frame, &screen));
    };
    // The same desktop gets exactly what the user left, including a window that
    // spans two screens or hangs over an edge.
    if same_screens(&saved.screens, screens) {
        return Some(bounds);
    }
    let (width, height) = fit_size(size, frame, screen);
    let bounds = Bounds { width, height, ..bounds };
    let outer = bounds.outer(frame, screen);
    let area = screen.area;
    Some(Bounds {
        x: bounds.x.min(area.x + area.width - outer.width).max(area.x),
        y: bounds.y.min(area.y + area.height - outer.height).max(area.y),
        ..bounds
    })
}

/// What the window looks like right now.
struct Sample {
    bounds: Bounds,
    maximized: bool,
    screens: Vec<Screen>,
}

fn covering_screen<'a>(bounds: &Bounds, screens: &'a [Screen]) -> Option<&'a Screen> {
    let area = |screen: &Screen| {
        let (width, height) = bounds.outer((0.0, 0.0), screen).overlap(&screen.area);
        width * height
    };
    screens
        .iter()
        .filter(|screen| area(screen) > 0.0)
        .max_by(|a, b| area(a).total_cmp(&area(b)))
}

/// A maximized window keeps the bounds it had before. If it was maximized on
/// another screen, those bounds follow it so it reopens on that screen.
fn merge(previous: Option<&Saved>, sample: Sample) -> Saved {
    let Sample { bounds, maximized, screens } = sample;
    let mut saved = Saved { version: VERSION, bounds, maximized, screens };
    let Some(previous) = previous.filter(|_| maximized) else {
        return saved;
    };
    let normal = previous.bounds;
    let target = covering_screen(&bounds, &saved.screens);
    match target {
        Some(target) if covering_screen(&normal, &saved.screens) != Some(target) => {
            saved.bounds = centered((normal.width, normal.height), (0.0, 0.0), target);
        }
        _ => {
            saved.bounds = normal;
            saved.screens = previous.screens.clone();
        }
    }
    saved
}

fn load(path: &Path) -> Option<Saved> {
    let bytes = crate::safe_fs::read_regular_bytes(path, FILE_LIMIT).ok()??;
    serde_json::from_slice::<Saved>(&bytes).ok().filter(Saved::valid)
}

/// The data directory is off limits to `safe_fs` writers, which serve user files.
fn store(path: &Path, saved: &Saved) -> Result<(), String> {
    let parent = path.parent().ok_or("窗口状态没有上级目录")?;
    let bytes = serde_json::to_vec_pretty(saved).map_err(|error| error.to_string())?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    file.write_all(&bytes)
        .and_then(|()| file.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| error.error.to_string())?;
    Ok(())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Default)]
struct Tracker {
    path: Option<PathBuf>,
    latest: Mutex<Option<Saved>>,
    /// The content of the file. Held while writing, so writes stay in order.
    written: Mutex<Option<Saved>>,
    changes: AtomicU64,
    saving: AtomicBool,
}

impl Tracker {
    fn record(&self, sample: Sample) {
        let mut latest = lock(&self.latest);
        *latest = Some(merge(latest.as_ref(), sample));
    }

    fn persist(&self) {
        let Some(path) = &self.path else { return };
        let mut written = lock(&self.written);
        let Some(latest) = lock(&self.latest).clone() else { return };
        if written.as_ref() == Some(&latest) {
            return;
        }
        match store(path, &latest) {
            Ok(()) => *written = Some(latest),
            Err(error) => eprintln!("窗口状态保存失败：{error}"),
        }
    }

    /// Returns true when the caller has to start the save worker.
    fn note_change(&self) -> bool {
        self.changes.fetch_add(1, Ordering::SeqCst);
        !self.saving.swap(true, Ordering::SeqCst)
    }

    /// Runs `save` once changes have paused, and again for a change that
    /// arrives while the worker is finishing.
    fn drain(&self, pause: impl Fn(), save: impl Fn()) {
        loop {
            let seen = self.changes.load(Ordering::SeqCst);
            pause();
            if self.changes.load(Ordering::SeqCst) != seen {
                continue;
            }
            save();
            self.saving.store(false, Ordering::SeqCst);
            if self.changes.load(Ordering::SeqCst) == seen || self.saving.swap(true, Ordering::SeqCst) {
                return;
            }
        }
    }
}

fn screen_of(monitor: &tauri::Monitor) -> Screen {
    let area = monitor.work_area();
    let physical = Rect {
        x: area.position.x.into(),
        y: area.position.y.into(),
        width: area.size.width.into(),
        height: area.size.height.into(),
    };
    Screen::from_physical(physical, monitor.scale_factor(), DESKTOP_IS_PHYSICAL)
}

fn screens(window: &WebviewWindow) -> tauri::Result<Vec<Screen>> {
    Ok(window.available_monitors()?.iter().map(screen_of).collect())
}

/// Must run on the main thread so the values belong to the same moment. A
/// hidden, minimized or full-screen window has no bounds worth keeping.
fn sample(window: &WebviewWindow) -> tauri::Result<Option<Sample>> {
    if !window.is_visible()? || window.is_minimized()? || window.is_fullscreen()? {
        return Ok(None);
    }
    let factor = window.scale_factor()?;
    let position = window.outer_position()?.cast::<f64>();
    let size = window.inner_size()?.to_logical::<f64>(factor);
    let unit = if DESKTOP_IS_PHYSICAL { 1.0 } else { factor };
    Ok(Some(Sample {
        bounds: Bounds {
            x: position.x / unit,
            y: position.y / unit,
            width: size.width,
            height: size.height,
        },
        maximized: window.is_maximized()?,
        screens: screens(window)?,
    }))
}

/// Only Windows has a frame here: the invisible resize border around the
/// undecorated window. A GTK window has no reliable outer size before it is mapped.
fn frame_size(window: &WebviewWindow) -> tauri::Result<(f64, f64)> {
    if !cfg!(windows) {
        return Ok((0.0, 0.0));
    }
    let factor = window.scale_factor()?;
    let outer = window.outer_size()?.to_logical::<f64>(factor);
    let inner = window.inner_size()?.to_logical::<f64>(factor);
    Ok(((outer.width - inner.width).max(0.0), (outer.height - inner.height).max(0.0)))
}

fn move_to(window: &WebviewWindow, bounds: &Bounds) -> tauri::Result<()> {
    if DESKTOP_IS_PHYSICAL {
        window.set_position(PhysicalPosition::new(bounds.x, bounds.y))
    } else {
        window.set_position(LogicalPosition::new(bounds.x, bounds.y))
    }
}

fn restore(window: &WebviewWindow, saved: Option<&Saved>) -> tauri::Result<Option<Saved>> {
    let screens = screens(window)?;
    let current = window.current_monitor()?.as_ref().map(screen_of);
    let primary = window.primary_monitor()?.as_ref().map(screen_of);
    let Some(bounds) = startup_bounds(saved, &screens, current, primary, frame_size(window)?) else {
        return Ok(None);
    };
    // Move first so the size is applied at the scale of the target screen, and
    // again because resizing or a scale change may shift the top left corner.
    move_to(window, &bounds)?;
    window.set_size(LogicalSize::new(bounds.width, bounds.height))?;
    move_to(window, &bounds)?;
    let maximized = saved.is_some_and(|saved| saved.maximized);
    if maximized {
        window.maximize()?;
    }
    Ok(Some(Saved { version: VERSION, bounds, maximized, screens }))
}

/// Places the main window, which `tauri.conf.json` creates hidden, and shows it.
/// Nothing that goes wrong while restoring may leave the window hidden.
pub fn restore_and_show(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    let path = app.path().app_data_dir().ok().map(|directory| directory.join(FILE_NAME));
    let restored = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let saved = path.as_deref().and_then(load);
        let latest = restore(&window, saved.as_ref()).unwrap_or_else(|error| {
            eprintln!("窗口位置恢复失败：{error}");
            None
        });
        (saved, latest)
    }));
    let (saved, latest) = restored.unwrap_or_default();
    app.manage(Tracker {
        path,
        latest: Mutex::new(latest),
        written: Mutex::new(saved),
        ..Tracker::default()
    });
    if let Err(error) = window.show() {
        eprintln!("主窗口显示失败：{error}");
    }
}

fn capture(app: &AppHandle) {
    let (Some(tracker), Some(window)) = (app.try_state::<Tracker>(), app.get_webview_window("main")) else {
        return;
    };
    if let Ok(Some(sample)) = sample(&window) {
        tracker.record(sample);
    }
}

/// The main window moved or changed size. The state is read after the changes
/// pause: while maximizing, a move can arrive before the maximized flag is set.
pub fn changed(app: &AppHandle) {
    let Some(tracker) = app.try_state::<Tracker>() else { return };
    if !tracker.note_change() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let tracker = app.state::<Tracker>();
        tracker.drain(
            || std::thread::sleep(SAVE_DELAY),
            || {
                let (done, captured) = mpsc::channel();
                let handle = app.clone();
                let queued = app.run_on_main_thread(move || {
                    capture(&handle);
                    let _ = done.send(());
                });
                if queued.is_ok() && captured.recv().is_ok() {
                    tracker.persist();
                }
            },
        );
    });
}

/// Saves at once, before the window hides or the application exits. Main thread only.
pub fn flush(app: &AppHandle) {
    capture(app);
    if let Some(tracker) = app.try_state::<Tracker>() {
        tracker.persist();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const NO_FRAME: (f64, f64) = (0.0, 0.0);

    fn screen(x: f64, y: f64, width: f64, height: f64, scale: f64) -> Screen {
        Screen { area: Rect { x, y, width, height }, scale }
    }

    fn bounds(x: f64, y: f64, width: f64, height: f64) -> Bounds {
        Bounds { x, y, width, height }
    }

    fn saved(bounds: Bounds, screens: &[Screen]) -> Saved {
        Saved { version: VERSION, bounds, maximized: false, screens: screens.to_vec() }
    }

    fn inside(bounds: &Bounds, frame: (f64, f64), screen: &Screen) -> bool {
        let outer = bounds.outer(frame, screen);
        let area = screen.area;
        outer.x >= area.x
            && outer.y >= area.y
            && outer.x + outer.width <= area.x + area.width
            && outer.y + outer.height <= area.y + area.height
    }

    fn first(screen: Screen) -> Bounds {
        startup_bounds(None, &[screen], Some(screen), Some(screen), NO_FRAME).unwrap()
    }

    #[test]
    fn first_launch_takes_most_of_the_work_area_and_is_centered() {
        // 1080p at 100% with a 40px taskbar.
        let full_hd = screen(0.0, 0.0, 1920.0, 1040.0, 1.0);
        assert_eq!(first(full_hd), bounds(192.0, 104.0, 1536.0, 832.0));
        // Large screens stop at the upper limit.
        let large = screen(0.0, 25.0, 2560.0, 1415.0, 1.0);
        assert_eq!(first(large), bounds(480.0, 232.0, 1600.0, 1000.0));
        // Small screens keep the minimum and still fit.
        let small = screen(0.0, 0.0, 800.0, 600.0, 1.0);
        assert_eq!(first(small), bounds(40.0, 20.0, 720.0, 560.0));
    }

    #[test]
    fn first_launch_never_starts_before_the_origin_of_a_tiny_work_area() {
        let tiny = screen(-640.0, 30.0, 640.0, 450.0, 1.0);
        assert_eq!(first(tiny), bounds(-640.0, 30.0, 720.0, 560.0));
    }

    #[test]
    fn first_launch_counts_the_scale_and_the_frame() {
        // Windows, 4K at 150%: the size is logical, the position physical.
        let scaled = screen(1920.0, -200.0, 3840.0, 2088.0, 1.5);
        let frame = (16.0, 9.0);
        let placed = startup_bounds(None, &[scaled], Some(scaled), None, frame).unwrap();
        assert_eq!((placed.width, placed.height), (1600.0, 1000.0));
        assert!(inside(&placed, frame, &scaled));
        // At 200% the minimum plus the frame only just fits.
        let tight = screen(0.0, 0.0, 1480.0, 1140.0, 2.0);
        let placed = startup_bounds(None, &[tight], Some(tight), None, frame).unwrap();
        assert_eq!((placed.width, placed.height), (720.0, 560.0));
        assert!(inside(&placed, frame, &tight));
    }

    #[test]
    fn first_launch_uses_the_current_screen_then_the_primary_then_any() {
        let main = screen(0.0, 0.0, 1440.0, 875.0, 1.0);
        let side = screen(1440.0, 0.0, 1920.0, 1080.0, 1.0);
        let all = [main, side];
        let on = |current, primary| startup_bounds(None, &all, current, primary, NO_FRAME).unwrap();
        assert!(inside(&on(Some(side), Some(main)), NO_FRAME, &side));
        assert!(inside(&on(None, Some(side)), NO_FRAME, &side));
        assert!(inside(&on(None, None), NO_FRAME, &main));
        assert_eq!(startup_bounds(None, &[], None, None, NO_FRAME), None);
    }

    #[test]
    fn mixed_scales_share_one_desktop() {
        // macOS reports each monitor multiplied by its own scale. A Retina
        // screen of 1440x900 points sits left of a 1920x1080 one.
        let physical = Rect { x: 1440.0, y: 0.0, width: 1920.0, height: 1080.0 };
        assert_eq!(Screen::from_physical(physical, 1.0, false).area, physical);
        let retina = Rect { x: -2880.0, y: 50.0, width: 2880.0, height: 1750.0 };
        assert_eq!(
            Screen::from_physical(retina, 2.0, false),
            screen(-1440.0, 25.0, 1440.0, 875.0, 1.0)
        );
        // Windows already has one physical desktop.
        assert_eq!(
            Screen::from_physical(retina, 2.0, true),
            screen(-2880.0, 50.0, 2880.0, 1750.0, 2.0)
        );
    }

    #[test]
    fn an_unchanged_desktop_restores_the_exact_bounds() {
        let main = screen(0.0, 25.0, 1440.0, 875.0, 1.0);
        let left = screen(-1920.0, -180.0, 1920.0, 1055.0, 1.0);
        let all = [main, left];
        for kept in [
            bounds(100.0, 60.0, 1000.0, 700.0),
            bounds(-1800.0, -150.0, 1200.0, 800.0),
            // Spans both screens, and hangs over the bottom edge.
            bounds(-900.0, 100.0, 1800.0, 700.0),
            bounds(200.0, 700.0, 1000.0, 700.0),
        ] {
            let state = saved(kept, &all);
            // The order in which the system lists the screens does not matter.
            let placed = startup_bounds(Some(&state), &[left, main], Some(main), Some(main), NO_FRAME);
            assert_eq!(placed, Some(kept));
        }
    }

    #[test]
    fn a_disconnected_screen_brings_the_window_to_the_primary() {
        let main = screen(0.0, 25.0, 1440.0, 875.0, 1.0);
        let side = screen(1440.0, 0.0, 2560.0, 1415.0, 1.0);
        let state = saved(bounds(1800.0, 100.0, 2000.0, 1200.0), &[main, side]);
        let placed = startup_bounds(Some(&state), &[main], Some(main), Some(main), NO_FRAME).unwrap();
        assert_eq!(placed, bounds(0.0, 25.0, 1440.0, 875.0));

        // A smaller window keeps its size and is centered.
        let state = saved(bounds(-1500.0, -900.0, 1000.0, 700.0), &[main, side]);
        let placed = startup_bounds(Some(&state), &[main], None, Some(main), NO_FRAME).unwrap();
        assert_eq!(placed, bounds(220.0, 112.0, 1000.0, 700.0));
    }

    #[test]
    fn an_unreachable_title_bar_is_not_restored_even_on_the_same_desktop() {
        let main = screen(0.0, 25.0, 1440.0, 875.0, 1.0);
        for lost in [
            bounds(1400.0, 100.0, 1000.0, 700.0),
            bounds(-950.0, 100.0, 1000.0, 700.0),
            bounds(100.0, -300.0, 1000.0, 700.0),
            bounds(100.0, 890.0, 1000.0, 700.0),
        ] {
            let state = saved(lost, &[main]);
            let placed = startup_bounds(Some(&state), &[main], Some(main), Some(main), NO_FRAME).unwrap();
            assert!(inside(&placed, NO_FRAME, &main), "{lost:?} -> {placed:?}");
        }
    }

    #[test]
    fn a_changed_screen_pulls_the_window_fully_inside() {
        let before = screen(0.0, 0.0, 2560.0, 1400.0, 1.0);
        let after = screen(0.0, 0.0, 1920.0, 1040.0, 1.0);
        let state = saved(bounds(900.0, 300.0, 1600.0, 1000.0), &[before]);
        let placed = startup_bounds(Some(&state), &[after], Some(after), Some(after), NO_FRAME).unwrap();
        assert_eq!(placed, bounds(320.0, 40.0, 1600.0, 1000.0));

        // Same pixels, but Windows went from 100% to 150%.
        let scaled = Screen { scale: 1.5, ..before };
        let frame = (16.0, 9.0);
        let placed = startup_bounds(Some(&state), &[scaled], Some(scaled), Some(scaled), frame).unwrap();
        assert!(inside(&placed, frame, &scaled), "{placed:?}");
        assert!(placed.width >= MIN_SIZE.0 && placed.height >= MIN_SIZE.1);
    }

    #[test]
    fn a_saved_size_below_the_minimum_is_raised() {
        let main = screen(0.0, 0.0, 1440.0, 875.0, 1.0);
        let state = saved(bounds(10.0, 10.0, 300.0, 200.0), &[main]);
        let placed = startup_bounds(Some(&state), &[main], Some(main), Some(main), NO_FRAME).unwrap();
        assert_eq!(placed, bounds(10.0, 10.0, 720.0, 560.0));
    }

    #[test]
    fn maximizing_keeps_the_bounds_to_return_to() {
        let main = screen(0.0, 25.0, 1440.0, 875.0, 1.0);
        let side = screen(1440.0, 0.0, 1920.0, 1080.0, 1.0);
        let normal = saved(bounds(100.0, 100.0, 1000.0, 700.0), &[main, side]);
        let sample = |bounds, maximized| Sample { bounds, maximized, screens: vec![main, side] };

        let maximized = merge(Some(&normal), sample(bounds(0.0, 25.0, 1440.0, 875.0), true));
        assert!(maximized.maximized);
        assert_eq!(maximized.bounds, normal.bounds);

        // Maximized on the other screen: reopen there, with the same size.
        let moved = merge(Some(&maximized), sample(bounds(1440.0, 0.0, 1920.0, 1080.0), true));
        assert!(moved.maximized);
        assert_eq!((moved.bounds.width, moved.bounds.height), (1000.0, 700.0));
        assert!(inside(&moved.bounds, NO_FRAME, &side));

        let back = merge(Some(&moved), sample(bounds(50.0, 60.0, 900.0, 600.0), false));
        assert_eq!(back, saved(bounds(50.0, 60.0, 900.0, 600.0), &[main, side]));
    }

    #[test]
    fn missing_or_damaged_files_are_ignored() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("nested").join(FILE_NAME);
        assert_eq!(load(&path), None);

        let main = screen(-0.1, 25.3, 1440.0, 875.0, 1.25);
        let state = Saved { maximized: true, ..saved(bounds(-10.5, 60.25, 1000.0, 700.0), &[main]) };
        store(&path, &state).unwrap();
        let loaded = load(&path).unwrap();
        assert_eq!((loaded.bounds, loaded.maximized), (state.bounds, true));
        assert!(same_screens(&loaded.screens, &state.screens));

        let text = std::fs::read_to_string(&path).unwrap();
        for damaged in [
            String::new(),
            text[..text.len() / 2].to_owned(),
            text.replace("\"version\": 1", "\"version\": 2"),
            text.replace("1000.0", "-1000.0"),
            text.replace("-10.5", "1e300"),
            "x".repeat(FILE_LIMIT as usize + 1),
        ] {
            assert_ne!(damaged, text);
            std::fs::write(&path, damaged).unwrap();
            assert_eq!(load(&path), None);
        }
    }

    #[test]
    fn persist_writes_the_latest_state_and_survives_a_failure() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(FILE_NAME);
        let main = screen(0.0, 0.0, 1440.0, 875.0, 1.0);
        let tracker = Tracker { path: Some(path.clone()), ..Tracker::default() };
        tracker.persist();
        assert!(!path.exists());

        let sample = |x| Sample { bounds: bounds(x, 0.0, 800.0, 600.0), maximized: false, screens: vec![main] };
        tracker.record(sample(1.0));
        tracker.record(sample(2.0));
        tracker.persist();
        assert_eq!(load(&path).unwrap().bounds.x, 2.0);

        // A directory in the way fails the write; the state is still pending.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        tracker.record(sample(3.0));
        tracker.persist();
        std::fs::remove_dir(&path).unwrap();
        tracker.persist();
        assert_eq!(load(&path).unwrap().bounds.x, 3.0);
    }

    #[test]
    fn a_burst_of_changes_saves_once_and_a_late_change_saves_again() {
        let tracker = Tracker::default();
        assert!(tracker.note_change());
        assert!(!tracker.note_change());
        let (pauses, saves) = (Cell::new(0), Cell::new(0));
        tracker.drain(
            || {
                pauses.set(pauses.get() + 1);
                // The window is still moving during the first two pauses.
                if pauses.get() <= 2 {
                    assert!(!tracker.note_change());
                }
            },
            || {
                saves.set(saves.get() + 1);
                if saves.get() == 1 {
                    assert!(!tracker.note_change());
                }
            },
        );
        assert_eq!((pauses.get(), saves.get()), (4, 2));
        assert!(tracker.note_change(), "the worker must have released its slot");
    }

    #[test]
    fn the_main_window_starts_hidden_with_the_same_minimum() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let window = &config["app"]["windows"][0];
        assert_eq!(window["visible"], false);
        assert_eq!(window["minWidth"].as_f64(), Some(MIN_SIZE.0));
        assert_eq!(window["minHeight"].as_f64(), Some(MIN_SIZE.1));
    }
}
