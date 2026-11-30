use fusa_supervisor::DesktopContract;
use serde::Deserialize;
use std::sync::{mpsc, Arc, Mutex};
use tauri::{LogicalSize, Runtime, WebviewWindow, WindowEvent};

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

#[derive(Default)]
pub(super) struct WindowSizing {
    requested: Option<WindowMinimum>,
    applied: Option<(LogicalSize<f64>, f64)>,
}

impl WindowSizing {
    pub(super) fn request<R: Runtime>(
        &mut self,
        window: &WebviewWindow<R>,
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

    fn refresh<R: Runtime>(
        &mut self,
        window: &WebviewWindow<R>,
    ) -> tauri::Result<Option<WindowMinimum>> {
        let Some(bounded) = self.requested else {
            return Ok(None);
        };
        if window.is_minimized()? {
            self.applied = None;
            return Ok(None);
        }
        let scale = window.scale_factor()?;
        let inner = window.inner_size()?;
        let outer = window.outer_size()?;
        let border_x = outer.width.saturating_sub(inner.width);
        let border_y = outer.height.saturating_sub(inner.height);
        let monitor = window.current_monitor()?;
        let work = monitor.as_ref().map(|monitor| monitor.work_area());
        let minimum = bounded.fit(work.map(|area| {
            LogicalSize::new(
                f64::from(area.size.width.saturating_sub(border_x)) / scale,
                f64::from(area.size.height.saturating_sub(border_y)) / scale,
            )
        }));
        if self.applied == Some((minimum, scale)) {
            return Ok(Some(bounded));
        }
        if let Some(work) = work {
            let grow = inner.width < (minimum.width * scale).round() as u32
                || inner.height < (minimum.height * scale).round() as u32;
            if grow {
                let pos = window.outer_position()?;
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
                    window.set_position(tauri::PhysicalPosition::new(x, y))?;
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
                if window.is_minimized()? {
                    self.applied = None;
                    return Ok(None);
                }
                let t = f64::from(step) / 6.0;
                window.set_size(LogicalSize::new(
                    current.width + (target.width - current.width) * t,
                    current.height + (target.height - current.height) * t,
                ))?;
                if step < 6 {
                    std::thread::sleep(std::time::Duration::from_millis(16));
                }
            }
        }
        if window.is_minimized()? {
            self.applied = None;
            return Ok(None);
        }
        window.set_min_size(Some(minimum))?;
        self.applied = Some((minimum, scale));
        Ok(Some(bounded))
    }
}

pub(super) fn watch_window_screen<R: Runtime>(
    window: WebviewWindow<R>,
    sizing: Arc<Mutex<WindowSizing>>,
) {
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
mod tests {
    use super::*;

    #[test]
    fn restores_the_requested_floor_after_leaving_a_smaller_monitor() {
        let floor = WindowMinimum {
            width: 1120.0,
            height: 560.0,
        };
        assert_eq!(
            floor.fit(Some(LogicalSize::new(900.0, 510.0))),
            LogicalSize::new(900.0, 510.0)
        );
        assert_eq!(
            floor.fit(Some(LogicalSize::new(1440.0, 900.0))),
            LogicalSize::new(1120.0, 560.0)
        );
    }
}
