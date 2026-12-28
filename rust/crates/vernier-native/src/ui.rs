use crate::{
    agent::{Event, Outcome, Run},
    db::{Session, Store, Turn},
    gateway::Gateway,
};
use anyhow::{Context, Result, ensure};
use eframe::egui::{self as eg, Color32 as Color, RichText as Text, Ui, vec2};
use std::{
    fs,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    time::Duration,
};

const INK: Color = Color::from_rgb(225, 231, 239);
const MUTED: Color = Color::from_rgb(147, 161, 182);
const BG: Color = Color::from_rgb(18, 23, 32);
const SIDE: Color = Color::from_rgb(24, 31, 43);
const CARD: Color = Color::from_rgb(33, 43, 59);
const TEAL: Color = Color::from_rgb(124, 222, 198);
const GOLD: Color = Color::from_rgb(241, 193, 122);

fn panel(color: Color, p: i8) -> eg::Frame {
    eg::Frame::new().fill(color).inner_margin(p)
}
fn card() -> eg::Frame {
    panel(CARD, 14).corner_radius(10)
}
fn sub(t: impl Into<String>) -> Text {
    Text::new(t).small().color(MUTED)
}
fn action(ui: &mut Ui, s: &str) -> eg::Response {
    ui.add(
        eg::Button::new(Text::new(s).strong().color(BG))
            .min_size(vec2(84., 32.))
            .corner_radius(8)
            .fill(TEAL),
    )
}
fn setup(ctx: &eg::Context) {
    let mut fonts = eg::FontDefinitions::default();
    let mut paths: Vec<_> = std::env::var_os("VERNIER_FONT")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    if let Ok(exe) = std::env::current_exe() {
        paths.push(exe.with_file_name("NotoSansSC.ttf"));
    }
    #[cfg(target_os = "linux")]
    paths.extend(
        [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        ]
        .into_iter()
        .map(PathBuf::from),
    );
    for p in paths {
        if let Ok(bytes) = fs::read(p) {
            fonts
                .font_data
                .insert("han".into(), Arc::new(eg::FontData::from_owned(bytes)));
            for family in [eg::FontFamily::Proportional, eg::FontFamily::Monospace] {
                fonts.families.entry(family).or_default().push("han".into());
            }
            break;
        }
    }
    ctx.set_fonts(fonts);
    let mut v = eg::Visuals::dark();
    v.override_text_color = Some(INK);
    v.panel_fill = BG;
    v.window_fill = SIDE;
    v.extreme_bg_color = BG;
    v.faint_bg_color = CARD;
    v.widgets.inactive.bg_fill = CARD;
    v.widgets.inactive.weak_bg_fill = CARD;
    v.selection.bg_fill = Color::from_rgb(42, 83, 89);
    ctx.set_visuals(v);
    ctx.style_mut(|s| {
        s.spacing.item_spacing = vec2(9., 9.);
        s.spacing.button_padding = vec2(11., 6.);
        for (kind, font) in &mut s.text_styles {
            font.size = match kind {
                eg::TextStyle::Heading => 21.,
                eg::TextStyle::Small => 13.,
                _ => 15.,
            };
        }
    });
}
pub fn open(home: PathBuf, project: PathBuf, url: String, key: Option<String>) -> Result<()> {
    let options = eframe::NativeOptions {
        viewport: eg::ViewportBuilder::default()
            .with_inner_size([1150., 760.])
            .with_min_inner_size([800., 560.]),
        ..Default::default()
    };
    eframe::run_native(
        "VERNIER  ·  R19",
        options,
        Box::new(move |cc| {
            setup(&cc.egui_ctx);
            Ok(Box::new(Desk::new(home, project, url, key)))
        }),
    )
    .map_err(|e| anyhow::anyhow!("无法打开图形窗口：{e}"))
}
struct Approval {
    action: String,
    path: String,
    before: Option<String>,
    after: Option<String>,
    reply: Sender<bool>,
}
enum Msg {
    Catalog(Result<Vec<String>>),
    Piece(String),
    Trace(String),
    Approve(Approval),
    Done(Result<Outcome>),
}
#[derive(PartialEq, Clone, Copy)]
enum Page {
    Chat,
    Notes,
    Annotate,
    Artifacts,
    Tools,
    Settings,
}
struct Desk {
    board: crate::annotation::Board,
    home: PathBuf,
    project: String,
    project_input: String,
    url: String,
    key: Option<String>,
    endpoint: String,
    store: Option<Store>,
    sessions: Vec<Session>,
    sid: String,
    hist: Vec<Turn>,
    q: String,
    archived: bool,
    rename: String,
    page: Page,
    models: Vec<String>,
    model: String,
    alt: String,
    prefix: String,
    tools: bool,
    input: String,
    tx: Sender<Msg>,
    rx: Receiver<Msg>,
    cancel: Arc<AtomicBool>,
    busy: bool,
    fetching: bool,
    approval: Option<Approval>,
    live: String,
    log: String,
    status: String,
    notes_query: String,
    heading: String,
    body: String,
    import: String,
    undo: Option<i64>,
    jump: Option<i64>,
    hover: Option<(String, f64)>,
    scale: i32,
}
impl Desk {
    fn new(home: PathBuf, project: PathBuf, url: String, key: Option<String>) -> Self {
        let (tx, rx) = mpsc::channel();
        let mut d = Self {
            board: Default::default(),
            home,
            project: String::new(),
            project_input: project.to_string_lossy().into_owned(),
            endpoint: url.clone(),
            url,
            key,
            store: None,
            sessions: vec![],
            sid: String::new(),
            hist: vec![],
            q: String::new(),
            archived: false,
            rename: String::new(),
            page: Page::Chat,
            models: vec![],
            model: String::new(),
            alt: String::new(),
            prefix: String::new(),
            tools: false,
            input: String::new(),
            tx,
            rx,
            cancel: Arc::new(AtomicBool::new(false)),
            busy: false,
            fetching: false,
            approval: None,
            live: String::new(),
            log: String::new(),
            status: String::new(),
            notes_query: String::new(),
            heading: String::new(),
            body: String::new(),
            import: String::new(),
            undo: None,
            jump: None,
            hover: None,
            scale: 15,
        };
        if let Err(e) = d.switch() {
            d.status = e.to_string();
            d.page = Page::Settings;
        }
        d
    }
    fn switch(&mut self) -> Result<()> {
        ensure!(!self.busy && !self.fetching, "请等待当前操作完成");
        let s = Store::open(&self.home, &PathBuf::from(self.project_input.trim()))?;
        self.project = self.project_input.trim().into();
        self.model = s.setting("model")?.unwrap_or_default();
        self.alt = s.setting("alternate")?.unwrap_or_default();
        self.scale = s
            .setting("scale")?
            .and_then(|s| s.parse::<i32>().ok())
            .unwrap_or(15)
            .clamp(12, 20);
        self.store = Some(s);
        self.sid.clear();
        self.board = Default::default();
        self.input.clear();
        self.live.clear();
        self.q.clear();
        self.archived = false;
        self.tools = false;
        self.heading.clear();
        self.body.clear();
        self.import.clear();
        self.undo = None;
        self.refresh()?;
        if let Some(first) = self.sessions.first() {
            self.sid = first.id.clone();
            self.refresh()?;
        }
        self.page = Page::Chat;
        self.status.clear();
        Ok(())
    }
    fn db(&self) -> Result<&Store> {
        self.store.as_ref().context("请先打开项目")
    }
    fn refresh(&mut self) -> Result<()> {
        self.sessions = self.db()?.sessions(&self.q, self.archived)?;
        if !self.sid.is_empty() {
            self.hist = self.db()?.history(&self.sid)?;
            self.rename = self.db()?.title(&self.sid)?;
        } else {
            self.hist.clear();
            self.rename.clear();
        }
        Ok(())
    }
    fn select(&mut self, sid: String) -> Result<()> {
        ensure!(!self.busy, "请等待当前任务完成");
        self.sid = sid;
        self.board = Default::default();
        self.page = Page::Chat;
        self.input.clear();
        self.live.clear();
        self.status.clear();
        self.jump = None;
        self.refresh()
    }
    fn fetch(&mut self) {
        if self.fetching {
            return;
        }
        self.fetching = true;
        let (tx, url, key) = (self.tx.clone(), self.url.clone(), self.key.clone());
        std::thread::spawn(move || {
            let _ = tx.send(Msg::Catalog(
                Gateway::new(&url, key).and_then(|a| a.models()),
            ));
        });
    }
    fn send(&mut self, model: String) -> Result<()> {
        ensure!(!self.busy, "任务正在运行");
        ensure!(!model.is_empty(), "请先刷新并选择模型");
        ensure!(
            !self.input.trim().is_empty() && self.input.len() <= 65536,
            "请输入 64 KiB 以内的消息"
        );
        let api = Gateway::new(&self.url, self.key.clone())?;
        if self.sid.is_empty() {
            self.sid = self.db()?.new_session("新会话")?;
            self.archived = false;
            self.q.clear();
        }
        self.db()?.save("model", &model)?;
        let db = Store::open(&self.home, &PathBuf::from(&self.project))?;
        let (sid, text, tools, tx) = (
            self.sid.clone(),
            self.input.clone(),
            self.tools,
            self.tx.clone(),
        );
        self.busy = true;
        self.live.clear();
        self.log.clear();
        self.status.clear();
        self.cancel = Arc::new(AtomicBool::new(false));
        let cancel = self.cancel.clone();
        let crops = self.board.attached.clone();
        std::thread::spawn(move || {
            let res = db.run(
                Run {
                    sid: &sid,
                    text: &text,
                    model_id: &model,
                    crops: &crops,
                    tools,
                    cancel: &cancel,
                    budget: 16,
                },
                &api,
                |event| {
                    let msg = match event {
                        Event::Text(s) => Msg::Piece(s.into()),
                        Event::Trace(s) => Msg::Trace(s.into()),
                        Event::Approve {
                            action,
                            path,
                            change,
                        } => {
                            let (reply, wait) = mpsc::channel();
                            if tx
                                .send(Msg::Approve(Approval {
                                    action: action.into(),
                                    path: path.into(),
                                    before: change.and_then(|c| c.old.clone()),
                                    after: change.map(|c| c.new.clone()),
                                    reply,
                                }))
                                .is_err()
                            {
                                return false;
                            }
                            return wait.recv().unwrap_or(false);
                        }
                    };
                    tx.send(msg).is_ok()
                },
            );
            let _ = tx.send(Msg::Done(res));
        });
        Ok(())
    }
    fn poll(&mut self) -> Result<()> {
        while let Ok(msg) = self.rx.try_recv() {
            match msg {
                Msg::Catalog(r) => {
                    self.fetching = false;
                    self.models = r?;
                    self.status = format!("已加载 {} 个模型", self.models.len());
                }
                Msg::Piece(s) => self.live.push_str(&s),
                Msg::Approve(a) => {
                    if self.cancel.load(Ordering::Acquire) {
                        let _ = a.reply.send(false);
                    } else {
                        self.approval = Some(a)
                    }
                }
                Msg::Trace(s) => {
                    self.live.clear();
                    self.log.push_str(&s);
                }
                Msg::Done(r) => {
                    self.busy = false;
                    self.approval = None;
                    self.refresh()?;
                    let outcome = r?;
                    if outcome.status != "error" {
                        self.board.attached.clear();
                        self.input.clear();
                    }
                    self.live.clear();
                    self.status.clear();
                }
            }
        }
        Ok(())
    }
    fn stop(&mut self) {
        self.cancel.store(true, Ordering::Release);
        if let Some(a) = self.approval.take() {
            let _ = a.reply.send(false);
        }
        self.status = "已请求停止，等待当前请求返回".into();
    }
    fn left(&mut self, ui: &mut Ui) -> Result<()> {
        ui.add_space(4.);
        ui.label(Text::new("V   VERNIER").size(19.).strong().color(TEAL));
        ui.label(sub(std::path::Path::new(&self.project)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()))
            .on_hover_text(&self.project);
        ui.add_space(9.);
        if ui
            .add_enabled(
                !self.busy,
                eg::Button::new(Text::new("＋   新会话").color(BG).strong())
                    .min_size(vec2(ui.available_width(), 36.))
                    .fill(TEAL),
            )
            .clicked()
        {
            self.archived = false;
            self.q.clear();
            self.select(String::new())?;
        }
        ui.add_space(5.);
        for (page, title) in [
            (Page::Notes, "知识库"),
            (Page::Annotate, "图片标注"),
            (Page::Artifacts, "产物库"),
            (Page::Tools, "工具与扩展"),
            (Page::Settings, "设置与项目"),
        ] {
            if ui.selectable_label(self.page == page, title).clicked() {
                self.page = if self.page == page { Page::Chat } else { page };
            }
        }
        ui.separator();
        ui.horizontal(|ui| {
            ui.label(sub("会话"));
            if ui.selectable_label(self.archived, "已归档").clicked() {
                self.archived = !self.archived;
            }
        });
        if self.store.is_none() {
            return Ok(());
        }
        if ui
            .add(eg::TextEdit::singleline(&mut self.q).hint_text("搜索标题或正文"))
            .changed()
            || self
                .sessions
                .first()
                .is_some_and(|s| s.archived != self.archived)
            || self.sessions.is_empty()
        {
            self.sessions = self.db()?.sessions(&self.q, self.archived)?;
        }
        eg::ScrollArea::vertical()
            .id_salt("sessions")
            .show(ui, |ui| -> Result<()> {
                let mut over = false;
                for mut s in self.sessions.clone() {
                    let width = ui.available_width();
                    let (rect, r) = ui.allocate_exact_size(vec2(width, 33.), eg::Sense::click());
                    let active = s.id == self.sid && self.page == Page::Chat;
                    if active || r.hovered() {
                        ui.painter().rect_filled(
                            rect,
                            6.,
                            if active {
                                Color::from_rgb(46, 65, 80)
                            } else {
                                CARD
                            },
                        );
                    }
                    let t = if s.pinned {
                        format!("★  {}", s.title)
                    } else {
                        s.title.clone()
                    };
                    let painter = ui.painter().with_clip_rect(rect.shrink2(vec2(7., 0.)));
                    let g = painter.layout_no_wrap(t, eg::FontId::proportional(15.), INK);
                    let extra = (g.size().x - width + 16.).max(0.);
                    let mut offset = 0.;
                    if r.hovered() {
                        over = true;
                        let now = ui.input(|i| i.time);
                        if self.hover.as_ref().is_none_or(|(id, _)| *id != s.id) {
                            self.hover = Some((s.id.clone(), now));
                        }
                        if extra > 0. {
                            offset = marquee(now - self.hover.as_ref().unwrap().1, extra);
                            ui.ctx().request_repaint_after(Duration::from_millis(17));
                        }
                    }
                    painter.galley(
                        rect.left_center() + vec2(8. - offset, -g.size().y / 2.),
                        g,
                        INK,
                    );
                    if r.clicked() && !self.busy {
                        self.select(s.id.clone())?;
                    }
                    let mut op = 0;
                    r.context_menu(|ui| {
                        if ui.button("复制会话 ID").clicked() {
                            ui.ctx().copy_text(s.id.clone());
                            ui.close();
                        }
                        if self.busy {
                            return;
                        }
                        for (i, name) in [
                            (1, "导出会话文字"),
                            (2, "预览交接并新建"),
                            (3, if s.pinned { "取消置顶" } else { "置顶" }),
                            (4, if s.archived { "移回会话" } else { "归档" }),
                            (5, "重命名"),
                        ] {
                            if ui.button(name).clicked() {
                                op = i;
                                ui.close();
                            }
                        }
                    });
                    match op {
                        1 => {
                            ui.ctx().copy_text(self.db()?.export(&s.id)?);
                            self.status = "已复制兼容 JSON，可保存后再导入".into();
                        }
                        2 => {
                            let text = self.db()?.handoff(&s.id)?;
                            self.select(String::new())?;
                            self.archived = false;
                            self.input = format!("{text}\n\n接下来请继续：");
                        }
                        3 | 4 => {
                            if op == 3 {
                                s.pinned = !s.pinned
                            } else {
                                s.archived = !s.archived
                            }
                            self.db()?.update(&s)?;
                            if op == 4 && self.sid == s.id {
                                self.select(String::new())?
                            } else {
                                self.refresh()?;
                            }
                        }
                        5 => {
                            self.select(s.id.clone())?;
                            ui.memory_mut(|m| m.request_focus(eg::Id::new("rename")));
                        }
                        _ => {}
                    }
                }
                if !over {
                    self.hover = None;
                }
                Ok(())
            })
            .inner
    }
    fn header(&mut self, ui: &mut Ui) -> Result<()> {
        ui.horizontal(|ui| -> Result<()> {
            if self.page != Page::Chat {
                if ui.button("←  返回会话").clicked() {
                    self.page = Page::Chat;
                }
            } else if self.sid.is_empty() {
                ui.heading("新会话");
            } else {
                let r = ui.add(
                    eg::TextEdit::singleline(&mut self.rename)
                        .id(eg::Id::new("rename"))
                        .desired_width((ui.available_width() - 240.).max(120.))
                        .frame(false)
                        .font(eg::TextStyle::Heading),
                );
                if r.lost_focus()
                    && !self.rename.trim().is_empty()
                    && let Some(mut a) = self.sessions.iter().find(|a| a.id == self.sid).cloned()
                    && self.rename != a.title
                {
                    a.title = self.rename.clone();
                    self.db()?.update(&a)?;
                    self.refresh()?;
                }
                if ui.button("复制 ID").clicked() {
                    ui.ctx().copy_text(self.sid.clone());
                }
            }
            ui.with_layout(eg::Layout::right_to_left(eg::Align::Center), |ui| {
                eg::ComboBox::from_id_salt("scale")
                    .selected_text(format!("{} px", self.scale))
                    .width(85.)
                    .show_ui(ui, |ui| {
                        for n in 12..=20 {
                            if ui
                                .selectable_value(&mut self.scale, n, format!("{n} px"))
                                .changed()
                                && let Some(s) = &self.store
                            {
                                let _ = s.save("scale", &n.to_string());
                            }
                        }
                    });
                ui.label(sub("R19   /   Rust"));
            });
            Ok(())
        })
        .inner
    }
    fn compose(&mut self, ui: &mut Ui) -> Result<()> {
        card()
            .show(ui, |ui| -> Result<()> {
                let r = ui.add_enabled(
                    !self.busy,
                    eg::TextEdit::multiline(&mut self.input)
                        .desired_rows(3)
                        .desired_width(f32::INFINITY)
                        .frame(false)
                        .hint_text("描述任务，或粘贴要继续处理的内容…"),
                );
                if !self.board.attached.is_empty() {
                    ui.horizontal(|ui| {
                        ui.colored_label(
                            TEAL,
                            format!("即将发送 {} 个图片选区", self.board.attached.len()),
                        );
                        if !self.busy && ui.small_button("移除图片").clicked() {
                            self.board.attached.clear();
                        }
                    });
                }
                let hot = r.has_focus()
                    && ui.input(|i| i.modifiers.command && i.key_pressed(eg::Key::Enter));
                ui.horizontal_wrapped(|ui| {
                    if ui
                        .add_enabled(
                            !self.fetching,
                            eg::Button::new(if self.fetching {
                                "获取中…"
                            } else {
                                "刷新模型"
                            }),
                        )
                        .clicked()
                    {
                        self.fetch();
                    }
                    picker(
                        ui,
                        "primary",
                        &mut self.model,
                        &self.models,
                        &mut self.prefix,
                        "选择模型",
                    );
                    ui.add_enabled(!self.busy, eg::Checkbox::new(&mut self.tools, "文件工具"))
                        .on_hover_text("每次读写都需确认。读取的内容会发送给模型。");
                    if self.busy {
                        if ui.button("■  停止").clicked() {
                            self.stop();
                        }
                    } else if (action(ui, "发送").on_hover_text("Ctrl + Enter").clicked() || hot)
                        && let Err(e) = self.send(self.model.clone())
                    {
                        self.status = e.to_string();
                    }
                });
                Ok(())
            })
            .inner
    }
    fn chat(&mut self, ui: &mut Ui) -> Result<()> {
        let total = self.hist.len();
        if total == 0 && !self.busy {
            ui.add_space((ui.available_height() * 0.26).max(12.));
            ui.vertical_centered(|ui| {
                ui.label(Text::new("VERNIER").size(14.).color(TEAL).strong());
                ui.add_space(7.);
                ui.label(Text::new("今天想完成什么？").size(29.).strong());
                ui.label(
                    Text::new("选择模型开始对话。项目文件只在逐次确认后提供给模型。").color(MUTED),
                );
                ui.add_space(12.);
                if ui.button("打开项目与连接设置").clicked() {
                    self.page = Page::Settings;
                }
            });
            return Ok(());
        }
        let mut annotate = None;
        let mut resume = None;
        ui.horizontal_top(|ui| {
            eg::ScrollArea::vertical()
                .id_salt(("chat", &self.sid))
                .stick_to_bottom(true)
                .max_width(ui.available_width() - 44.)
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    for t in &self.hist {
                        ui.push_id(t.seq, |ui| {
                            let user = card().show(ui, |ui| {
                                ui.set_min_width((ui.available_width() - 2.).max(10.));
                                ui.label(Text::new(&t.user).size(self.scale as f32));
                            });
                            if Some(t.seq) == self.jump {
                                user.response.scroll_to_me(Some(eg::Align::Center));
                                self.jump = None;
                            }
                            ui.add_space(5.);
                            ui.horizontal(|ui| {
                                ui.label(Text::new("V").strong().color(TEAL));
                                ui.label(sub(&t.model));
                                ui.label(sub(format!("{} tokens", t.tokens)));
                                if t.status != "done" {
                                    ui.colored_label(GOLD, status(&t.status));
                                }
                            });
                            if !t.log.is_empty() {
                                ui.collapsing("执行过程", |ui| {
                                    ui.monospace(&t.log);
                                });
                            }
                            ui.label(Text::new(&t.assistant).size(self.scale as f32));
                            ui.horizontal(|ui| {
                                if ui.small_button("复制").clicked() {
                                    ui.ctx().copy_text(t.assistant.clone());
                                }
                                if ui
                                    .small_button("标注")
                                    .on_hover_text("将回答带入知识库，可选取原文并补充批注")
                                    .clicked()
                                {
                                    annotate = Some((t.user.clone(), t.assistant.clone()));
                                }
                                if !self.busy && t.status != "done" {
                                    if ui
                                        .small_button("▶")
                                        .on_hover_text("在本会话继续，发送前可编辑")
                                        .clicked()
                                    {
                                        resume = Some(false);
                                    }
                                    if ui
                                        .small_button("⇄")
                                        .on_hover_text("切换到备用模型，发送前可编辑")
                                        .clicked()
                                    {
                                        resume = Some(true);
                                    }
                                }
                            });
                            ui.add_space(18.);
                        });
                    }
                    if self.busy {
                        ui.label(&self.input);
                        ui.spinner();
                        if !self.log.is_empty() {
                            ui.monospace(&self.log);
                        }
                        ui.label(Text::new(&self.live).size(self.scale as f32));
                    }
                });
            ui.vertical(|ui| {
                let (rect, resp) = ui.allocate_exact_size(
                    vec2(32., ui.available_height().max(30.)),
                    eg::Sense::click(),
                );
                let count = total.min((rect.height() / 14.) as usize);
                for i in 0..count {
                    let index = if count == 1 {
                        total - 1
                    } else {
                        i * (total - 1) / (count - 1)
                    };
                    let center =
                        rect.center() + vec2(0., (i as f32 - (count - 1) as f32 / 2.) * 14.);
                    let d = resp.hover_pos().map_or(100., |p| (p.y - center.y).abs());
                    let weight = (1. - d / 52.).max(0.);
                    let w = ui
                        .ctx()
                        .animate_value_with_time(resp.id.with(i), weight, 0.18);
                    let width = 5. + w * 9.;
                    ui.painter().line_segment(
                        [center - vec2(width, 0.), center + vec2(width, 0.)],
                        eg::Stroke::new(2.0_f32, if d <= 7. { TEAL } else { MUTED }),
                    );
                    if d <= 7. {
                        resp.clone()
                            .on_hover_text(crate::clip(&self.hist[index].user, 180));
                        if resp.clicked() {
                            self.jump = Some(self.hist[index].seq);
                        }
                    }
                }
            });
        });
        if let Some((title, body)) = annotate {
            self.heading = crate::clip(&title, 120).into();
            self.body = body + "\n\n批注：";
            self.page = Page::Notes;
        }
        if let Some(alt) = resume {
            if alt && self.alt.is_empty() {
                self.page = Page::Settings;
                self.status = "请先选择备用模型".into();
            } else {
                if alt {
                    self.model = self.alt.clone();
                }
                self.board.attached.clear();
                self.input = "请从上次未完成处继续，先核对已有结果。".into();
            }
        }
        Ok(())
    }
    fn library(&mut self, ui: &mut Ui) -> Result<()> {
        eg::ScrollArea::vertical()
            .id_salt("library")
            .show(ui, |ui| -> Result<()> {
                match self.page {
                    Page::Annotate => {
                        if self.busy {
                            ui.label("本轮结束后可继续添加标注。");
                        } else if let Some(text) = self.board.show(ui)? {
                            self.input.push_str(&text);
                            self.page = Page::Chat;
                        }
                    }
                    Page::Notes => {
                        ui.heading("知识库");
                        ui.label(sub("项目笔记和回答标注。点击引用后才会放入待发消息。"));
                        card()
                            .show(ui, |ui| -> Result<()> {
                                ui.add(
                                    eg::TextEdit::singleline(&mut self.heading).hint_text("标题"),
                                );
                                ui.add(
                                    eg::TextEdit::multiline(&mut self.body)
                                        .desired_width(f32::INFINITY)
                                        .hint_text("内容和批注"),
                                );
                                if action(ui, "保存笔记").clicked() {
                                    self.db()?.note(&self.heading, &self.body)?;
                                    self.heading.clear();
                                    self.body.clear();
                                }
                                Ok(())
                            })
                            .inner?;
                        ui.add(
                            eg::TextEdit::singleline(&mut self.notes_query).hint_text("按内容筛选"),
                        );
                        for (n, title, body) in self.db()?.notes(&self.notes_query)? {
                            ui.push_id(n, |ui| {
                                ui.collapsing(title, |ui| {
                                    ui.label(&body);
                                    if !self.busy && ui.button("引用到输入框").clicked() {
                                        self.input.push_str(&format!("\n[参考资料]\n{body}\n"));
                                        self.page = Page::Chat;
                                    }
                                });
                            });
                        }
                    }
                    Page::Artifacts => {
                        ui.heading("产物库");
                        ui.label(sub(
                            "最近 100 次写入和检查点。撤销前将核对当前文件完整内容。",
                        ));
                        let rows = self.db()?.artifacts()?;
                        if rows.is_empty() {
                            ui.label("本项目还没有文件改动。");
                        }
                        for a in rows {
                            card()
                                .show(ui, |ui| -> Result<()> {
                                    ui.push_id(a.id, |ui| -> Result<()> {
                                        ui.label(Text::new(&a.change.path).strong());
                                        ui.label(sub(format!(
                                            "记录 {}  ·  {}  ·  {}",
                                            a.id, a.state, a.sid
                                        )));
                                        ui.collapsing("查看改动", |ui| {
                                            preview(ui, a.change.old.as_deref(), &a.change.new);
                                        });
                                        if a.state == "saved"
                                            && a.change.old.is_some()
                                            && !self.busy
                                        {
                                            if self.undo == Some(a.id) {
                                                if ui.button("确认恢复原文").clicked() {
                                                    self.undo = None;
                                                    self.db()?.undo(a.id)?;
                                                }
                                                if ui.button("取消").clicked() {
                                                    self.undo = None;
                                                }
                                            } else if ui.button("撤销").clicked() {
                                                self.undo = Some(a.id);
                                            }
                                        }
                                        Ok(())
                                    })
                                    .inner
                                })
                                .inner?;
                        }
                    }
                    Page::Tools => {
                        ui.heading("工具与扩展");
                        ui.label(sub("当前会话的内置工具。所有操作都需要逐次确认。"));
                        ui.add_enabled(
                            !self.busy,
                            eg::Checkbox::new(&mut self.tools, "向模型提供项目文件工具"),
                        );
                        for (k, d) in [
                            ("list", "列出目录中的普通项目文件"),
                            ("read", "读取不超过 256 KiB 的文本"),
                            ("search", "按原文搜索并返回行号"),
                            ("edit", "精确替换一处原文"),
                            ("write", "创建或覆盖文件，保存写入记录"),
                        ] {
                            card().show(ui, |ui| {
                                ui.colored_label(TEAL, k);
                                ui.label(d);
                            });
                        }
                    }
                    Page::Settings => {
                        ui.heading("项目");
                        ui.label(sub(
                            "使用本机项目的绝对路径。切换项目会清空尚未发送的输入。",
                        ));
                        ui.add(
                            eg::TextEdit::singleline(&mut self.project_input)
                                .desired_width(f32::INFINITY),
                        );
                        if action(ui, "打开项目").clicked() {
                            self.switch()?;
                        }
                        ui.separator();
                        ui.heading("模型连接");
                        ui.label(sub("OpenAI 兼容地址。自定义网关会接收对话和经确认的文件。"));
                        ui.add_enabled(
                            self.key.is_none() && !self.busy && !self.fetching,
                            eg::TextEdit::singleline(&mut self.endpoint)
                                .desired_width(f32::INFINITY),
                        );
                        if self.key.is_some() {
                            ui.label("已使用环境密钥，网关地址由启动环境固定。");
                        }
                        if ui
                            .add_enabled(
                                !self.busy && !self.fetching,
                                eg::Button::new("连接并读取目录"),
                            )
                            .clicked()
                        {
                            Gateway::new(&self.endpoint, None)?;
                            if self.url != self.endpoint {
                                self.model.clear();
                                self.alt.clear();
                                self.models.clear();
                            }
                            self.url = self.endpoint.clone();
                            self.board.attached.clear();
                            self.fetch();
                        }
                        ui.label("备用模型");
                        let old = self.alt.clone();
                        picker(
                            ui,
                            "alt",
                            &mut self.alt,
                            &self.models,
                            &mut self.prefix,
                            "未选择",
                        );
                        if self.alt != old {
                            self.db()?.save("alternate", &self.alt)?;
                        }
                        ui.separator();
                        ui.heading("导入会话");
                        ui.label(sub(
                            "粘贴 VERNIER 导出的 JSON。导入会生成独立会话，不继承授权。",
                        ));
                        ui.add(
                            eg::TextEdit::multiline(&mut self.import)
                                .desired_rows(4)
                                .desired_width(f32::INFINITY),
                        );
                        if ui
                            .add_enabled(!self.busy, eg::Button::new("导入文字"))
                            .clicked()
                        {
                            let id = self.db()?.import(&self.import)?;
                            self.import.clear();
                            self.q.clear();
                            self.archived = false;
                            self.select(id)?;
                        }
                    }
                    Page::Chat => {}
                }
                Ok(())
            })
            .inner
    }
    fn paint(&mut self, ctx: &eg::Context) -> Result<()> {
        self.poll()?;
        if self.busy || self.fetching {
            ctx.request_repaint_after(Duration::from_millis(45));
        }
        if self.busy && ctx.input(|i| i.viewport().close_requested()) {
            ctx.send_viewport_cmd(eg::ViewportCommand::CancelClose);
            self.stop();
        }
        eg::SidePanel::left("rail")
            .default_width(241.)
            .width_range(190.0..=360.)
            .frame(panel(SIDE, 15))
            .show(ctx, |ui| self.left(ui))
            .inner?;
        eg::TopBottomPanel::top("head")
            .frame(panel(BG, 16))
            .show(ctx, |ui| self.header(ui))
            .inner?;
        if !self.status.is_empty() {
            eg::TopBottomPanel::bottom("notice")
                .frame(panel(SIDE, 10))
                .show(ctx, |ui| {
                    ui.horizontal_wrapped(|ui| {
                        if ui.small_button("×").clicked() {
                            self.status.clear();
                        }
                        ui.colored_label(GOLD, &self.status);
                    });
                });
        }
        if self.page == Page::Chat && self.store.is_some() {
            eg::TopBottomPanel::bottom("composer")
                .frame(panel(BG, 20))
                .show(ctx, |ui| self.compose(ui))
                .inner?;
        }
        eg::CentralPanel::default()
            .frame(panel(BG, 22))
            .show(ctx, |ui| {
                if self.page == Page::Chat {
                    self.chat(ui)
                } else {
                    self.library(ui)
                }
            })
            .inner?;
        if let Some(a) = &self.approval {
            let mut grant = None;
            eg::Modal::new(eg::Id::new("consent")).show(ctx, |ui| {
                ui.set_width(530.);
                ui.heading("仅批准本次操作");
                ui.label(&self.project);
                ui.colored_label(GOLD, format!("{}  ·  {}", a.action, a.path));
                if let Some(text) = &a.after {
                    eg::ScrollArea::vertical()
                        .max_height(280.)
                        .show(ui, |ui| preview(ui, a.before.as_deref(), text));
                } else {
                    ui.label(format!(
                        "结果将发送到 {}，使用模型 {}",
                        self.url, self.model
                    ));
                }
                ui.horizontal(|ui| {
                    if ui.button("拒绝并停止").clicked() {
                        grant = Some(false);
                    }
                    if action(ui, "允许一次").clicked() {
                        grant = Some(true);
                    }
                });
            });
            if let Some(value) = grant
                && let Some(a) = self.approval.take()
            {
                let _ = a.reply.send(value);
            }
        }
        Ok(())
    }
}
impl eframe::App for Desk {
    fn update(&mut self, ctx: &eg::Context, _: &mut eframe::Frame) {
        if let Err(e) = self.paint(ctx) {
            self.status = e.to_string();
            ctx.request_repaint();
        }
    }
}
fn preview(ui: &mut Ui, old: Option<&str>, new: &str) {
    if let Some(text) = old {
        ui.colored_label(GOLD, "修改前");
        ui.monospace(text);
    }
    ui.colored_label(TEAL, "写入内容");
    ui.monospace(new);
}
fn picker(
    ui: &mut Ui,
    id: &str,
    selected: &mut String,
    list: &[String],
    q: &mut String,
    hint: &str,
) {
    eg::ComboBox::from_id_salt(id)
        .width(220.)
        .truncate()
        .selected_text(if selected.is_empty() {
            hint
        } else {
            selected.as_str()
        })
        .show_ui(ui, |ui| {
            ui.add(eg::TextEdit::singleline(q).hint_text("搜索模型"));
            let f = q.to_lowercase();
            for m in list.iter().filter(|x| x.to_lowercase().contains(&f)) {
                ui.selectable_value(selected, m.clone(), m);
            }
            if list.is_empty() {
                ui.label("请先读取模型列表");
            }
        });
}
fn status(s: &str) -> &str {
    match s {
        "interrupted" => "用户已停止",
        "disconnected" => "上次进程意外退出，未重复执行",
        "denied" => "操作被拒绝",
        "error" => "请求出错",
        "unverified" => "已写入并核对内容，未运行项目检查",
        "limit" => "达到工具轮次上限",
        "running" => "执行中",
        "imported" => "已导入",
        _ => s,
    }
}
fn marquee(t: f64, extra: f32) -> f32 {
    let trip = extra / 38.;
    let x = (t as f32) % (2. * trip + 2.);
    ((x - 1.).clamp(0., trip) - (x - trip - 2.).clamp(0., trip)) * 38.
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hover_reaches_both_ends() {
        assert_eq!(marquee(0., 76.), 0.);
        assert_eq!(marquee(3.25, 76.), 76.);
        assert_eq!(marquee(6., 76.), 0.);
    }
    #[test]
    fn render_pages() -> Result<()> {
        let home = tempfile::tempdir()?;
        let root = tempfile::tempdir()?;
        let ctx = eg::Context::default();
        setup(&ctx);
        let mut desk = Desk::new(
            home.path().into(),
            root.path().into(),
            crate::gateway::DEFAULT.into(),
            None,
        );
        let sid = desk.db()?.new_session("项目一")?;
        let n = desk.db()?.begin(&sid, "询问", "fixture")?;
        desk.db()?.finish(n, "答案", "done", "", 0)?;
        desk.select(sid)?;
        for p in [
            Page::Chat,
            Page::Notes,
            Page::Annotate,
            Page::Artifacts,
            Page::Tools,
            Page::Settings,
        ] {
            desk.page = p;
            let out = ctx.run(
                eg::RawInput {
                    screen_rect: Some(eg::Rect::from_min_size(eg::Pos2::ZERO, vec2(1100., 720.))),
                    ..Default::default()
                },
                |c| desk.paint(c).unwrap(),
            );
            assert!(!out.shapes.is_empty());
        }
        Ok(())
    }
}
