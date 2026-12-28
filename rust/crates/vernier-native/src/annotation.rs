//! Image bytes stay local until an explicit "attach crops" action. Only selected pixels
//! are encoded for the gateway. The transcript keeps the coordinates and notes.
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use eframe::egui::{self as eg, Color32, Pos2, Rect, TextureHandle, Ui, vec2};
use image::{DynamicImage, ImageFormat, ImageReader};
use std::{io::Cursor, path::PathBuf};

#[derive(Debug)]
struct Area {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    note: String,
}
impl Area {
    fn from_rect(start: Pos2, end: Pos2, rect: Rect, w: u32, h: u32) -> Option<Self> {
        let r = Rect::from_two_pos(start, end).intersect(rect);
        if r.width() < 3. || r.height() < 3. {
            return None;
        }
        let x = |v: f32| (((v - rect.left()) / rect.width() * w as f32).round() as u32).min(w);
        let y = |v: f32| (((v - rect.top()) / rect.height() * h as f32).round() as u32).min(h);
        let a = x(r.left());
        let b = y(r.top());
        let c = x(r.right());
        let d = y(r.bottom());
        (c > a && d > b).then(|| Self {
            x: a,
            y: b,
            w: c - a,
            h: d - b,
            note: String::new(),
        })
    }
    fn display(&self, rect: Rect, w: u32, h: u32) -> Rect {
        let scale = rect.size() / vec2(w as f32, h as f32);
        Rect::from_min_size(
            rect.min + vec2(self.x as f32, self.y as f32) * scale,
            vec2(self.w as f32, self.h as f32) * scale,
        )
    }
    fn crop(&self, img: &DynamicImage) -> Result<String> {
        let cropped = img.crop_imm(self.x, self.y, self.w, self.h);
        let small = if self.w > 960 || self.h > 960 {
            cropped.thumbnail(960, 960)
        } else {
            cropped
        };
        let mut encoded = Cursor::new(vec![]);
        small.write_to(&mut encoded, ImageFormat::Png)?;
        Ok(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(encoded.into_inner())
        ))
    }
}
#[derive(Default)]
pub struct Board {
    pub path: String,
    source: String,
    img: Option<DynamicImage>,
    tex: Option<TextureHandle>,
    areas: Vec<Area>,
    start: Option<Pos2>,
    pub attached: Vec<String>,
}
impl Board {
    pub fn load(&mut self, ctx: &eg::Context) -> Result<()> {
        let path = PathBuf::from(self.path.trim().trim_matches('"'));
        ensure!(
            path.is_absolute()
                && path.is_file()
                && !path.is_symlink()
                && path.metadata()?.len() <= 16 * 1024 * 1024,
            "请指定本地 PNG 或 JPEG 文件的绝对路径，最大 16 MiB"
        );
        let mut reader = ImageReader::open(&path)?.with_guessed_format()?;
        ensure!(
            matches!(reader.format(), Some(ImageFormat::Png | ImageFormat::Jpeg)),
            "请选择 PNG 或 JPEG"
        );
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(8192);
        limits.max_image_height = Some(8192);
        limits.max_alloc = Some(96 * 1024 * 1024);
        reader.limits(limits);
        let img = reader.decode()?;
        let preview = img.thumbnail(1600, 1200).to_rgba8();
        let pixels = eg::ColorImage::from_rgba_unmultiplied(
            [preview.width() as usize, preview.height() as usize],
            preview.as_raw(),
        );
        self.tex = Some(ctx.load_texture("review", pixels, eg::TextureOptions::LINEAR));
        self.source = path
            .file_name()
            .context("图片名无效")?
            .to_string_lossy()
            .into_owned();
        self.img = Some(img);
        self.areas.clear();
        self.start = None;
        Ok(())
    }
    fn compose(&mut self, attach: bool) -> Result<String> {
        ensure!(!self.areas.is_empty(), "请先拖动框选区域");
        let img = self.img.as_ref().context("请先载入图片")?;
        let mut text = format!(
            "\n图片标注 · {} · {}×{} px\n",
            self.source,
            img.width(),
            img.height()
        );
        let mut images = vec![];
        let mut used = 0;
        for (i, a) in self.areas.iter().enumerate() {
            text.push_str(&format!(
                "区域 {}（左 {}，上 {}，宽 {}，高 {}）：{}\n",
                i + 1,
                a.x,
                a.y,
                a.w,
                a.h,
                a.note
            ));
            if attach {
                let data = a.crop(img)?;
                used += data.len();
                ensure!(used < 1_420_000, "图片区域过大，请缩小选区或仅引用文字");
                images.push(data);
            }
        }
        self.attached = images;
        Ok(text)
    }
    pub fn show(&mut self, ui: &mut Ui) -> Result<Option<String>> {
        ui.heading("图片标注");
        ui.label("拖入 PNG 或 JPEG，或输入本机路径。拖动框选多个区域，按编号添加说明。");
        let mut load = false;
        if let Some(path) = ui.input(|i| i.raw.dropped_files.first().and_then(|v| v.path.clone())) {
            self.path = path.to_string_lossy().into_owned();
            load = true;
        }
        ui.horizontal(|ui| {
            ui.add(
                eg::TextEdit::singleline(&mut self.path)
                    .desired_width((ui.available_width() - 105.).max(200.))
                    .hint_text("文件绝对路径"),
            );
            load |= ui.button("载入图片").clicked();
        });
        if load {
            self.load(ui.ctx())?;
        }
        let (Some(tex), Some(img)) = (&self.tex, &self.img) else {
            return Ok(None);
        };
        let scale = (ui.available_width() / tex.size_vec2().x)
            .min(400. / tex.size_vec2().y)
            .min(1.);
        let r = ui.add(
            eg::Image::new(tex)
                .fit_to_exact_size(tex.size_vec2() * scale)
                .sense(eg::Sense::drag()),
        );
        let rect = r.rect;
        if r.drag_started() {
            self.start = ui.input(|i| i.pointer.press_origin());
        }
        let paint = ui.painter().with_clip_rect(rect);
        let stroke = eg::Stroke::new(2.0_f32, Color32::from_rgb(255, 139, 61));
        if let (Some(start), Some(p)) = (self.start, r.interact_pointer_pos())
            && let Some(a) = Area::from_rect(start, p, rect, img.width(), img.height())
        {
            paint.rect_stroke(
                a.display(rect, img.width(), img.height()),
                2.,
                stroke,
                eg::StrokeKind::Inside,
            );
            if r.drag_stopped() && self.areas.len() < 8 {
                self.areas.push(a);
            }
        }
        if r.drag_stopped() {
            self.start = None;
        }
        for (i, a) in self.areas.iter_mut().enumerate() {
            let box_rect = a.display(rect, img.width(), img.height());
            paint.rect_stroke(box_rect, 2., stroke, eg::StrokeKind::Inside);
            paint.circle_filled(box_rect.min + vec2(11., 11.), 10., stroke.color);
            paint.text(
                box_rect.min + vec2(11., 11.),
                eg::Align2::CENTER_CENTER,
                i + 1,
                eg::FontId::proportional(14.),
                Color32::BLACK,
            );
            ui.horizontal(|ui| {
                ui.label(format!("区域 {}", i + 1));
                ui.add(
                    eg::TextEdit::singleline(&mut a.note)
                        .desired_width(f32::INFINITY)
                        .hint_text("要关注或修改的细节"),
                );
            });
        }
        let mut request = None;
        ui.horizontal_wrapped(|ui| {
            if ui.button("撤销框选").clicked() {
                self.areas.pop();
            }
            if ui.button("仅引用文字").clicked() {
                request = Some(false);
            }
            if ui.button("附上所选区域并预览消息").clicked() {
                request = Some(true);
            }
        });
        ui.label("最多 8 个选区。发送消息时只上传框选范围内的像素。新会话和文字导出不包含图片。");
        request.map(|v| self.compose(v)).transpose()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reversed_drag_clips_and_excludes_surroundings() -> Result<()> {
        let r = Rect::from_min_size(eg::pos2(10., 15.), vec2(100., 100.));
        let area = Area::from_rect(eg::pos2(150., 160.), eg::pos2(60., 65.), r, 10, 10).unwrap();
        assert_eq!((area.x, area.y, area.w, area.h), (5, 5, 5, 5));
        let img = image::RgbaImage::from_fn(10, 10, |x, y| {
            image::Rgba([if x >= 5 && y >= 5 { 0 } else { 255 }, 0, 0, 255])
        });
        let mut board = Board {
            areas: vec![area],
            img: Some(DynamicImage::ImageRgba8(img)),
            ..Default::default()
        };
        assert!(board.compose(false)?.contains("宽 5"));
        assert!(board.attached.is_empty());
        board.compose(true)?;
        let cropped = image::load_from_memory(
            &STANDARD.decode(board.attached[0].split_once(',').unwrap().1)?,
        )?
        .to_rgba8();
        assert_eq!(cropped.dimensions(), (5, 5));
        assert!(cropped.pixels().all(|p| p[0] == 0));
        Ok(())
    }
}
