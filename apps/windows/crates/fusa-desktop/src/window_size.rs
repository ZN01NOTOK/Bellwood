use fusa_supervisor::DesktopContract;
use serde::Deserialize;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use tauri::{LogicalSize, PhysicalRect, PhysicalSize, Runtime, WebviewWindow, WindowEvent};

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WindowMinimum {
    pub width: f64,
    pub height: f64,
}

impl WindowMinimum {
    pub fn valid(self) -> bool {
        self.width.is_finite() && self.height.is_finite() && self.width > 0.0 && self.height > 0.0
    }

    fn fit(self, available: Option<LogicalSize<f64>>) -> LogicalSize<f64> {
        let requested = LogicalSize::new(self.width, self.height);
        available.map_or(requested, |area| {
            LogicalSize::new(self.width.min(area.width), self.height.min(area.height))
        })
    }
}

pub(super) struct WindowScreen {
    scale: f64,
    inner: PhysicalSize<u32>,
    border_x: u32,
    border_y: u32,
    work: Option<PhysicalRect<i32, u32>>,
}

pub(super) trait SizingWindow: Clone + Send + 'static {
    fn screen(&self) -> tauri::Result<Option<WindowScreen>>;
    fn grow_to(&self, screen: &WindowScreen, minimum: LogicalSize<f64>) -> tauri::Result<bool>;
    fn set_floor(&self, floor: LogicalSize<f64>) -> tauri::Result<()>;
    fn on_window_event(&self, handler: impl Fn(&WindowEvent) + Send + 'static);
}

#[derive(Default)]
pub(super) struct WindowSizeRequests {
    sizing: OnceLock<Arc<Mutex<WindowSizing>>>,
}

impl WindowSizeRequests {
    pub(super) fn request(
        &self,
        window: &impl SizingWindow,
        contract: &DesktopContract,
        requested: WindowMinimum,
    ) -> Option<WindowMinimum> {
        let sizing = self.sizing.get_or_init(|| {
            let state = Arc::new(Mutex::new(WindowSizing::default()));
            watch_window_screen(window.clone(), Arc::clone(&state));
            state
        });
        sizing
            .lock()
            .ok()?
            .request(window, contract, requested)
            .ok()
            .flatten()
    }
}

#[derive(Default)]
struct WindowSizing {
    requested: Option<WindowMinimum>,
    applied: Option<(LogicalSize<f64>, f64)>,
}

impl WindowSizing {
    fn request(
        &mut self,
        window: &impl SizingWindow,
        contract: &DesktopContract,
        requested: WindowMinimum,
    ) -> tauri::Result<Option<WindowMinimum>> {
        let bounded = WindowMinimum {
            width: requested.width.round().clamp(
                contract.window_min_width_bounds.min.into(),
                contract.window_min_width_bounds.max.into(),
            ),
            height: requested.height.round().clamp(
                contract.window_min_height_bounds.min.into(),
                contract.window_min_height_bounds.max.into(),
            ),
        };
        self.requested = Some(bounded);
        self.refresh(window)
    }

    fn refresh(&mut self, window: &impl SizingWindow) -> tauri::Result<Option<WindowMinimum>> {
        let Some(bounded) = self.requested else {
            return Ok(None);
        };
        let Some(screen) = window.screen()? else {
            self.applied = None;
            return Ok(None);
        };
        let minimum = bounded.fit(screen.work.map(|area| {
            LogicalSize::new(
                f64::from(area.size.width.saturating_sub(screen.border_x)) / screen.scale,
                f64::from(area.size.height.saturating_sub(screen.border_y)) / screen.scale,
            )
        }));
        if self.applied == Some((minimum, screen.scale)) {
            return Ok(Some(bounded));
        }
        if !window.grow_to(&screen, minimum)? {
            self.applied = None;
            return Ok(None);
        }
        window.set_floor(minimum)?;
        self.applied = Some((minimum, screen.scale));
        Ok(Some(bounded))
    }
}

impl<R: Runtime> SizingWindow for WebviewWindow<R> {
    fn screen(&self) -> tauri::Result<Option<WindowScreen>> {
        if self.is_minimized()? {
            return Ok(None);
        }
        let scale = self.scale_factor()?;
        let inner = self.inner_size()?;
        let outer = self.outer_size()?;
        Ok(Some(WindowScreen {
            scale,
            inner,
            border_x: outer.width.saturating_sub(inner.width),
            border_y: outer.height.saturating_sub(inner.height),
            work: self.current_monitor()?.map(|monitor| *monitor.work_area()),
        }))
    }

    fn grow_to(&self, screen: &WindowScreen, minimum: LogicalSize<f64>) -> tauri::Result<bool> {
        let WindowScreen {
            scale,
            inner,
            border_x,
            border_y,
            work,
        } = *screen;
        if let Some(work) = work {
            let grow = inner.width < (minimum.width * scale).round() as u32
                || inner.height < (minimum.height * scale).round() as u32;
            if grow {
                let pos = self.outer_position()?;
                let right = i64::from(work.position.x) + i64::from(work.size.width);
                let bottom = i64::from(work.position.y) + i64::from(work.size.height);
                let width = f64::from(inner.width).max(minimum.width * scale).round() as i64
                    + i64::from(border_x);
                let height = f64::from(inner.height).max(minimum.height * scale).round() as i64
                    + i64::from(border_y);
                let x = i64::from(pos.x)
                    .min(right - width)
                    .max(i64::from(work.position.x)) as i32;
                let y = i64::from(pos.y)
                    .min(bottom - height)
                    .max(i64::from(work.position.y)) as i32;
                if (x, y) != (pos.x, pos.y) {
                    self.set_position(tauri::PhysicalPosition::new(x, y))?;
                }
            }
        }
        let current = inner.to_logical::<f64>(scale);
        if current.width < minimum.width || current.height < minimum.height {
            let target = LogicalSize::new(
                current.width.max(minimum.width),
                current.height.max(minimum.height),
            );
            for step in 1..=6 {
                if self.is_minimized()? {
                    return Ok(false);
                }
                let t = f64::from(step) / 6.0;
                self.set_size(LogicalSize::new(
                    current.width + (target.width - current.width) * t,
                    current.height + (target.height - current.height) * t,
                ))?;
                if step < 6 {
                    std::thread::sleep(std::time::Duration::from_millis(16));
                }
            }
        }
        Ok(!self.is_minimized()?)
    }

    fn set_floor(&self, floor: LogicalSize<f64>) -> tauri::Result<()> {
        self.set_min_size(Some(floor))
    }

    fn on_window_event(&self, handler: impl Fn(&WindowEvent) + Send + 'static) {
        WebviewWindow::on_window_event(self, handler);
    }
}

fn watch_window_screen(window: impl SizingWindow, sizing: Arc<Mutex<WindowSizing>>) {
    // Coalesce drag and restore events without waiting on native window calls from the event loop.
    let (wake, changes) = mpsc::sync_channel(1);
    window.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::Moved(_)
                | WindowEvent::Resized(_)
                | WindowEvent::ScaleFactorChanged { .. }
        ) {
            let _ = wake.try_send(());
        }
    });
    std::thread::spawn(move || {
        while changes.recv().is_ok() {
            if let Ok(mut state) = sizing.lock() {
                let _ = state.refresh(&window);
            }
        }
    });
}

#[cfg(test)]
#[path = "window_size_tests.rs"]
mod tests;
