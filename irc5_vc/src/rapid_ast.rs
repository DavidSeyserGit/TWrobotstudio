//! AST definitions for ABB RAPID modules, declarations, routines, statements, and expressions.

#[derive(Clone, Debug)]
pub struct ModuleAst {
    pub name: String,
    pub is_sys: bool,
    pub decls: Vec<Decl>,
    pub routines: Vec<Routine>,
}

#[derive(Clone, Debug)]
pub struct Decl {
    pub storage: String, // VAR | PERS | CONST
    pub local: bool,
    pub ty: String,
    pub name: String,
    pub dims: Vec<Expr>,
    pub init: Option<Expr>,
    pub line: usize,
}

#[derive(Clone, Debug)]
pub struct Param {
    pub name: String,
    pub ty: String,
    pub optional: bool,
    pub is_switch: bool,
    pub by_ref: bool,
}

#[derive(Clone, Debug)]
pub struct Routine {
    pub kind: String, // PROC | FUNC | TRAP
    pub ret_ty: Option<String>,
    pub name: String,
    pub params: Vec<Param>,
    pub body: Vec<Stmt>,
    pub error_body: Vec<Stmt>,
    pub line: usize,
    pub end_line: usize,
}

#[derive(Clone, Debug)]
pub struct Arg {
    pub name: Option<String>,
    pub is_switch: bool,
    pub expr: Option<Expr>,
}

#[derive(Clone, Debug)]
pub enum Expr {
    Num(f64),
    Bool(bool),
    Str(String),
    Id(String, usize),
    Agg(Vec<Expr>),
    Un(String, Box<Expr>),
    Bin(String, Box<Expr>, Box<Expr>),
    Index(Box<Expr>, Vec<Expr>),
    Comp(Box<Expr>, String),
    Call(String, Vec<Arg>, usize),
}

#[derive(Clone, Debug)]
pub enum Stmt {
    Decl(Decl),
    Assign { target: Expr, expr: Expr, line: usize },
    Call { name: String, args: Vec<Arg>, line: usize },
    If { branches: Vec<(Expr, Vec<Stmt>)>, else_body: Vec<Stmt>, line: usize },
    For { var: String, from: Expr, to: Expr, step: Option<Expr>, body: Vec<Stmt>, line: usize },
    While { cond: Expr, body: Vec<Stmt>, line: usize },
    Test { expr: Expr, cases: Vec<(Vec<Expr>, Vec<Stmt>)>, def: Vec<Stmt>, line: usize },
    Return { expr: Option<Expr>, line: usize },
    Exit { line: usize },
    Raise { expr: Option<Expr>, line: usize },
    Retry { line: usize },
    TryNext { line: usize },
    Goto { label: String, line: usize },
    Label { name: String, line: usize },
}

pub fn stmt_line(s: &Stmt) -> usize {
    match s {
        Stmt::Decl(d) => d.line,
        Stmt::Assign { line, .. } | Stmt::Call { line, .. } | Stmt::If { line, .. }
        | Stmt::For { line, .. } | Stmt::While { line, .. } | Stmt::Test { line, .. }
        | Stmt::Return { line, .. } | Stmt::Exit { line } | Stmt::Raise { line, .. }
        | Stmt::Retry { line } | Stmt::TryNext { line } | Stmt::Goto { line, .. }
        | Stmt::Label { line, .. } => *line,
    }
}
