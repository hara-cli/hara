// Standalone MD/CSV worker. Never accepts a path; input is its bounded stdin.
// No parser dependencies, network, model, or filesystem operations.
#![no_std]
use core::{panic::PanicInfo, slice, str};

#[panic_handler]
fn panic(_: &PanicInfo<'_>) -> ! {
    unsafe extern "C" { fn _exit(status: i32) -> !; }
    unsafe { _exit(1) }
}

const MD_MAX: usize = 1_000_000;
const CSV_MAX: usize = 5_000_000;
const CSV_OUT: usize = 1024 * 1024;
const MD_OUT: usize = 8 * 1024 * 1024;
const CELL_MAX: usize = 4096;
const ROWS: usize = 200;
const COLS: usize = 50;

type Result<T> = core::result::Result<T, ()>;

fn accepted_text(bytes: &[u8]) -> Result<&str> {
    let s = str::from_utf8(bytes).map_err(|_| ())?;
    let s = s.strip_prefix('\u{feff}').unwrap_or(s);
    if ["%PDF-", "GIF87a", "GIF89a"].iter().any(|prefix| s.starts_with(prefix)) { return Err(()); }
    if s.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) { return Err(()); }
    Ok(s)
}

struct Out<'a> { bytes: &'a mut [u8], len: usize }
impl<'a> Out<'a> {
    fn new(bytes: &'a mut [u8]) -> Self { Self { bytes, len: 0 } }
    fn add(&mut self, b: &str) -> Result<()> {
        let end = self.len.checked_add(b.len()).filter(|n| *n <= self.bytes.len()).ok_or(())?;
        self.bytes[self.len..end].copy_from_slice(b.as_bytes()); self.len = end; Ok(())
    }
    fn number(&mut self, mut n: usize) -> Result<()> {
        let mut digits = [0u8; 20];
        let mut i = digits.len();
        loop {
            i -= 1; digits[i] = b'0' + (n % 10) as u8; n /= 10;
            if n == 0 { break; }
        }
        self.add(str::from_utf8(&digits[i..]).map_err(|_| ())?)
    }
    fn json(&mut self, s: &str) -> Result<()> {
        self.add("\"")?;
        for c in s.chars() {
            match c {
                '"' => self.add("\\\"")?,
                '\\' => self.add("\\\\")?,
                '\n' => self.add("\\n")?,
                '\r' => self.add("\\r")?,
                '\t' => self.add("\\t")?,
                // Preserve byte-level data in the typed plain string; renderer must isolate
                // and visibly escape bidi/zero-width controls before display.
                c => { let mut buf = [0; 4]; self.add(c.encode_utf8(&mut buf))?; }
            }
        }
        self.add("\"")
    }
}
fn markdown(s: &str, mut out: Out<'_>) -> Result<usize> {
    out.add("{\"kind\":\"md\",\"presentation\":\"plain\",\"complete\":true,\"text\":")?;
    out.json(s)?;
    out.add("}")?;
    Ok(out.len)
}

// The state machine validates the entire bounded input while retaining only the
// first 200 x 50 cells; it does not allocate a field per input cell or per row.
#[derive(Clone, Copy, PartialEq, Eq)]
enum State { Start, Bare, Quoted, Closed }
struct Table<'a> {
    out: Out<'a>,
    rows: usize, col: usize, columns: usize, more_columns: bool,
    cell: [u8; CELL_MAX], cell_len: usize, clipped: bool,
}
impl<'a> Table<'a> {
    fn new(mut out: Out<'a>) -> Result<Self> {
        out.add("{\"kind\":\"csv\",\"rows\":[")?;
        Ok(Self { out, rows:0, col:0, columns:0, more_columns:false, cell:[0; CELL_MAX], cell_len:0, clipped:false })
    }
    fn visible(&self) -> bool { self.rows < ROWS && self.col < COLS }
    fn char(&mut self, c: char) {
        if self.visible() && !self.clipped {
            if self.cell_len + c.len_utf8() <= CELL_MAX {
                let end = self.cell_len + c.len_utf8();
                c.encode_utf8(&mut self.cell[self.cell_len..end]);
                self.cell_len = end;
            }
            else { self.clipped = true; }
        }
    }
    fn field(&mut self) -> Result<()> {
        if self.visible() {
            if self.col == 0 {
                if self.rows > 0 { self.out.add(",")?; }
                self.out.add("[")?;
            } else { self.out.add(",")?; }
            self.out.add("{\"kind\":\"text\",\"display\":")?;
            self.out.json(str::from_utf8(&self.cell[..self.cell_len]).map_err(|_| ())?)?;
            if self.clipped { self.out.add(",\"clipped\":true")?; }
            self.out.add("}")?;
        }
        self.col = self.col.checked_add(1).ok_or(())?;
        self.cell_len = 0; self.clipped = false;
        Ok(())
    }
    fn row(&mut self) -> Result<()> {
        self.field()?;
        if self.rows < ROWS {
            self.out.add("]")?;
            self.columns = self.columns.max(self.col.min(COLS));
        }
        self.more_columns |= self.col > COLS;
        self.rows = self.rows.checked_add(1).ok_or(())?;
        self.col = 0;
        Ok(())
    }
    fn finish(mut self) -> Result<usize> {
        self.out.add("],\"shownRows\":")?; self.out.number(self.rows.min(ROWS))?;
        self.out.add(",\"shownColumns\":")?; self.out.number(self.columns)?;
        self.out.add(",\"totalRows\":")?; self.out.number(self.rows)?;
        self.out.add(",\"moreRows\":")?; self.out.add(if self.rows > ROWS { "true" } else { "false" })?;
        self.out.add(",\"moreColumns\":")?; self.out.add(if self.more_columns { "true" } else { "false" })?;
        self.out.add("}")?;
        Ok(self.out.len)
    }
}
fn csv(s: &str, out: Out<'_>) -> Result<usize> {
    let mut table = Table::new(out)?;
    let mut state = State::Start;
    let mut chars = s.chars().peekable();
    let mut pending = false;
    while let Some(c) = chars.next() {
        pending = true;
        match (state, c) {
            (State::Quoted, '"') => {
                if chars.peek() == Some(&'"') { chars.next(); table.char('"'); }
                else { state = State::Closed; }
            }
            (State::Quoted, c) => table.char(c),
            (State::Start, '"') => state = State::Quoted,
            (State::Bare | State::Closed, '"') => return Err(()),
            (_, ',') => { table.field()?; state = State::Start; }
            (_, '\r' | '\n') => {
                if c == '\r' && chars.peek() == Some(&'\n') { chars.next(); }
                table.row()?; state = State::Start; pending = false;
            }
            (State::Closed, _) => return Err(()),
            (_, c) => { state = State::Bare; table.char(c); }
        }
    }
    if state == State::Quoted { return Err(()); }
    if pending { table.row()?; }
    table.finish()
}
// C owns fixed, disjoint buffers and verifies the same limits before entry.
// The parser never allocates, calls OS I/O, or returns a reference into its input.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn preview_parse(format: u32, input: *const u8, len: usize,
    output: *mut u8, capacity: usize) -> usize {
    let (in_cap, out_cap) = match format { 1 => (MD_MAX, MD_OUT), 2 => (CSV_MAX, CSV_OUT), _ => return 0 };
    if len > in_cap || capacity != out_cap || input.is_null() || output.is_null() { return 0; }
    let bytes = unsafe { slice::from_raw_parts(input, len) };
    let text = match accepted_text(bytes) { Ok(s) => s, Err(()) => return 0 };
    let out = Out::new(unsafe { slice::from_raw_parts_mut(output, capacity) });
    let result = match format { 1 => markdown(text, out), 2 => csv(text, out), _ => Err(()) };
    result.unwrap_or(0)
}

// No unwinding crosses this ABI. The linked core library may reference the
// personality symbol even with panic=abort; defensively terminate if called.
#[unsafe(no_mangle)]
pub extern "C" fn rust_eh_personality() -> ! {
    unsafe extern "C" { fn _exit(status: i32) -> !; }
    unsafe { _exit(1) }
}
