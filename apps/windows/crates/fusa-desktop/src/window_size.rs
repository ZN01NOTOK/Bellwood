use fusa_supervisor::DesktopContract;
use serde::Deserialize;
use tauri::{LogicalSize, Runtime, WebviewWindow};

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
}

pub(super) fn apply_window_minimum<R: Runtime>(
    window: &WebviewWindow<R>,
    contract: &DesktopContract,
    requested: WindowMinimum,
) -> tauri::Result<WindowMinimum> {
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
    let scale = window.scale_factor()?;
    let inner = window.inner_size()?;
    let outer = window.outer_size()?;
    let border_x = outer.width.saturating_sub(inner.width);
    let border_y = outer.height.saturating_sub(inner.height);
    let mut minimum = LogicalSize::new(bounded.width, bounded.height);
    if let Some(monitor) = window.current_monitor()? {
        let work = monitor.work_area();
        minimum.width = minimum
            .width
            .min(f64::from(work.size.width.saturating_sub(border_x)) / scale);
        minimum.height = minimum
            .height
            .min(f64::from(work.size.height.saturating_sub(border_y)) / scale);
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
    window.set_min_size(Some(minimum))?;
    Ok(bounded)
}
