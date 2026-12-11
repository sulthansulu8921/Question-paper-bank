import io
import csv
import re
import json
import uuid
import hashlib
from typing import Dict, List, Tuple, Any, Optional
import openpyxl
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter
from django.db import transaction
from django.utils import timezone
from django.utils.text import slugify

from materials.models import (
    SubjectiveQuestion,
    SubQuestion,
    QuestionOption,
    Answer,
    Scenario,
    ImportBatch,
    QuestionImportJob,
    SourceDocument,
    ImportAuditLog
)
from master_data.models import (
    CALevel,
    ICAIPaper,
    ICAIChapter,
    ICAITopic
)


# ─────────────────────────────────────────────────────────────────────────────
# 1. TABLE PARSER & RECONSTRUCTION (SPEC PAGE 4 & 6)
# ─────────────────────────────────────────────────────────────────────────────

def _parse_pipe_lines_to_table(raw_lines: List[str], row_num: int = 0, col_name: str = "Table") -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    trimmed_lines: List[str] = [ln.strip() for ln in raw_lines if ln and ln.strip()]
    if not trimmed_lines:
        return None, None

    # Strip outer Markdown pipes (`| A | B |`) ONLY when the whole table uses outer borders,
    # NOT when an individual body row merely starts & ends with empty cells (` | val | | `).
    use_outer_borders = all(
        s.startswith("|") and s.endswith("|") and s.count("|") >= 2
        for s in trimmed_lines
    )

    cleaned_lines: List[str] = []
    for s in trimmed_lines:
        if use_outer_borders:
            s = s[1:-1].strip()
        # Skip Markdown separator lines like "--- | :--- | ---: "
        cells_check = [c.strip() for c in s.split("|")]
        if cells_check and all(re.match(r"^:?-{2,}:?$", c) for c in cells_check if c != "") and any(c for c in cells_check):
            continue
        cleaned_lines.append(s)

    if not cleaned_lines:
        return None, None

    grid = [[c.strip() for c in ln.split("|")] for ln in cleaned_lines]
    headers = grid[0]
    if not headers:
        return None, None

    header_len = len(headers)
    norm_rows = []
    for r in grid[1:]:
        if len(r) < header_len:
            r = r + [""] * (header_len - len(r))
        elif len(r) > header_len:
            r = r[:header_len - 1] + [" | ".join(r[header_len - 1:])]
        norm_rows.append(r)

    return {"headers": headers, "rows": norm_rows, "type": "cursor"}, None


def _html_table_to_bracket_block(html_table: str) -> str:
    rows_out: List[str] = []
    for tr_m in re.finditer(r"<tr\b[^>]*>(.*?)</tr>", html_table, flags=re.S | re.I):
        cells: List[str] = []
        for cell_m in re.finditer(r"<t[hd]\b[^>]*>(.*?)</t[hd]>", tr_m.group(1), flags=re.S | re.I):
            txt = re.sub(r"<[^>]+>", " ", cell_m.group(1))
            txt = re.sub(r"\s+", " ", txt).strip().replace("|", "/")
            cells.append(txt)
        if cells:
            rows_out.append(" | ".join(cells))
    if not rows_out:
        return ""
    return "\n[TABLE]\n" + "\n".join(rows_out) + "\n[/TABLE]\n"


def split_text_and_tables(cell: str, row_num: int = 0, col_name: str = "Table") -> Tuple[str, List[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """
    Parses inline [TABLE]...[/TABLE] blocks (plus tolerant variants: spaced tags,
    unclosed [TABLE] pipe blocks, HTML <table>, and Markdown pipe divider tables)
    into ordered placeholder tokens ([TABLE-1], [TABLE-2], ...) and structured JSON tables.
    """
    if not cell:
        return "", [], None

    cell_str = str(cell).strip()
    if not cell_str:
        return "", [], None

    # 1. Normalize HTML <table> blocks
    if re.search(r"<table\b", cell_str, flags=re.I):
        cell_str = re.sub(r"<table\b[^>]*>.*?</table>", lambda m: _html_table_to_bracket_block(m.group(0)), cell_str, flags=re.S | re.I)

    # 2. Normalize closed [ TABLE ]...[/ TABLE(S) ], symmetric [TABLE-N]...[/TABLE-N], and mismatched [TABLE-N]...[/TABLE] without swallowing outer placeholders
    cell_str = re.sub(r"\[\s*TABLE\s*\](.*?)\[\s*/\s*TABLES?\s*\]", lambda m: f"[TABLE]{m.group(1)}[/TABLE]", cell_str, flags=re.S | re.I)
    cell_str = re.sub(r"\[\s*TABLE([_-]?\d+)\s*\](.*?)\[\s*/\s*TABLE\1\s*\]", lambda m: f"[TABLE]{m.group(2)}[/TABLE]", cell_str, flags=re.S | re.I)
    cell_str = re.sub(r"\[\s*TABLE([_\s-]+\d+)\s*\]((?:(?!\[\s*TABLE\b).)*?)\[\s*/\s*TABLES?\s*\]", lambda m: f"[TABLE]{m.group(2)}[/TABLE]", cell_str, flags=re.S | re.I)

    # 3. Extract pipe lines immediately after an unclosed [TABLE] tag
    def _close_unclosed_table(txt: str) -> str:
        parts = re.split(r"(\[TABLE\].*?\[/TABLE\])", txt, flags=re.S | re.I)
        out_parts = []
        for part in parts:
            if part.upper().startswith("[TABLE]") and part.upper().endswith("[/TABLE]"):
                out_parts.append(part)
                continue
            def _repl_unclosed(m):
                tail = m.group(1)
                pipe_lines = []
                rest_lines = []
                collecting = True
                for ln in tail.splitlines():
                    if collecting and "|" in ln and ln.strip():
                        pipe_lines.append(ln)
                    elif collecting and not ln.strip() and not pipe_lines:
                        continue
                    else:
                        collecting = False
                        rest_lines.append(ln)
                if not pipe_lines:
                    return m.group(0)
                rebuilt = "[TABLE]\n" + "\n".join(pipe_lines) + "\n[/TABLE]"
                if rest_lines:
                    rebuilt += "\n" + "\n".join(rest_lines)
                return rebuilt
            part = re.sub(r"\[\s*TABLE\s*\]([\s\S]*)$", _repl_unclosed, part, flags=re.I)
            out_parts.append(part)
        return "".join(out_parts)

    if re.search(r"\[\s*TABLE\b", cell_str, flags=re.I):
        cell_str = _close_unclosed_table(cell_str)

    # 4. Convert standalone Markdown pipe tables (with explicit --- separator line) outside [TABLE] blocks
    md_parts = re.split(r"(\[TABLE\].*?\[/TABLE\])", cell_str, flags=re.S | re.I)
    norm_md_parts = []
    md_pattern = re.compile(
        r"(^[^\n]*\|[^\n]*\r?\n\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*(?:\r?\n[^\n]*\|[^\n]*)+)",
        flags=re.M
    )
    for part in md_parts:
        if part.upper().startswith("[TABLE]") and part.upper().endswith("[/TABLE]"):
            norm_md_parts.append(part)
        else:
            norm_md_parts.append(md_pattern.sub(lambda m: f"\n[TABLE]\n{m.group(1).strip()}\n[/TABLE]\n", part))
    cell_str = "".join(norm_md_parts)

    tables: List[Dict[str, Any]] = []
    idx = 0
    error_dict = None

    def repl(m):
        nonlocal idx, error_dict
        block_content = m.group(1).strip()
        raw_lines = [ln for ln in block_content.splitlines() if ln.strip()]
        tbl, err = _parse_pipe_lines_to_table(raw_lines, row_num=row_num, col_name=col_name)
        if not tbl:
            return ""
        idx += 1
        if err and not error_dict:
            error_dict = err
        tables.append(tbl)
        return f"[TABLE-{idx}]"

    text = re.sub(r"\[TABLE\](.*?)\[/TABLE\]", repl, cell_str, flags=re.S | re.I)
    return text.strip(), tables, error_dict


def pack_tables(tables_list: Optional[List[Dict[str, Any]]]) -> Optional[List[Dict[str, Any]]]:
    """Preserves all parsed tables as a list when non-empty, or None."""
    if not tables_list:
        return None
    return list(tables_list)


def reconstruct_text_with_tables(text: str, table_data: Any) -> str:
    """
    Replaces [TABLE-1], [TABLE_1], [TABLE], etc. back with inline [TABLE]...[/TABLE]
    blocks so Excel export is completely lossless for round-trip editing.
    """
    if not text:
        return ""
    if not table_data:
        return text

    tables = []
    if isinstance(table_data, str):
        try:
            parsed = json.loads(table_data)
            if isinstance(parsed, list):
                tables = parsed
            elif isinstance(parsed, dict) and parsed.get("headers"):
                tables = [parsed]
        except Exception:
            tables = []
    elif isinstance(table_data, list):
        tables = table_data
    elif isinstance(table_data, dict) and table_data.get("headers"):
        tables = [table_data]

    if not tables:
        return text

    seq_idx = 0

    def repl(m):
        nonlocal seq_idx
        raw_token = m.group(0)
        num_match = re.search(r'\d+', raw_token)
        if num_match:
            idx = int(num_match.group(0)) - 1
        else:
            idx = seq_idx
            seq_idx += 1
        if 0 <= idx < len(tables):
            t = tables[idx]
            headers = t.get("headers", [])
            rows = t.get("rows", [])
            block_lines = ["\n[TABLE]", " | ".join(str(h) for h in headers)]
            for r in rows:
                block_lines.append(" | ".join(str(c) for c in r))
            block_lines.append("[/TABLE]\n")
            return "\n".join(block_lines)
        return raw_token

    return re.sub(r"\[TABLE(?:[_-]\d+)?\]", repl, text, flags=re.I).strip()


# ─────────────────────────────────────────────────────────────────────────────
# 2. HIERARCHY RESOLUTION (ANY QUALIFICATION: CA, CMA, CS, UPSC, IT)
# ─────────────────────────────────────────────────────────────────────────────

def resolve_or_create_hierarchy(
    qualification: str,
    level_name: str,
    paper_name: str,
    chapter_name: str,
    topic_name: str
) -> Tuple[CALevel, ICAIPaper, ICAIChapter, ICAITopic]:
    """
    Resolves or auto-creates the Qualification -> Level -> Paper -> Chapter -> Topic hierarchy.
    Works for ANY qualification (CA, CMA, CS, UPSC, etc.) without hardcoding.
    """
    qual = qualification.strip().upper() if qualification else "CA"
    lvl_name = level_name.strip() if level_name else f"{qual} Level 1"
    ppr_name = paper_name.strip() if paper_name else "General Paper"
    ch_name = chapter_name.strip() if chapter_name else "General Chapter"
    top_name = topic_name.strip() if topic_name else "General Topic"

    # 1. Level (match on exact name first, then optional "<QUAL> <name>" variant)
    level_obj = CALevel.objects.filter(name__iexact=lvl_name).first()
    if not level_obj and qual and not lvl_name.upper().startswith(f"{qual} "):
        level_obj = CALevel.objects.filter(qualification__iexact=qual, name__iexact=f"{qual} {lvl_name}").first()
    if not level_obj:
        level_obj = CALevel.objects.create(
            qualification=qual,
            name=lvl_name,
            slug=slugify(lvl_name)[:120]
        )
    elif qual and level_obj.qualification.upper() != qual:
        level_obj.qualification = qual
        level_obj.save(update_fields=['qualification'])

    # 2. Paper (exact match under level first, then "<Paper N> - <name>" suffix match)
    paper_obj = ICAIPaper.objects.filter(level=level_obj, name__iexact=ppr_name).first()
    if not paper_obj:
        paper_obj = ICAIPaper.objects.filter(level=level_obj, name__iendswith=f"- {ppr_name}").first()
    if not paper_obj:
        paper_obj = ICAIPaper.objects.create(
            level=level_obj,
            name=ppr_name,
            slug=slugify(f"{level_obj.slug}-{ppr_name}")[:200]
        )

    # 3. Chapter
    chapter_obj = ICAIChapter.objects.filter(paper=paper_obj, name__iexact=ch_name).first()
    if not chapter_obj:
        chapter_obj = ICAIChapter.objects.create(
            paper=paper_obj,
            name=ch_name,
            slug=slugify(f"{paper_obj.slug}-{ch_name}")[:300]
        )

    # 4. Topic
    topic_obj = ICAITopic.objects.filter(chapter=chapter_obj, name__iexact=top_name).first()
    if not topic_obj:
        topic_obj = ICAITopic.objects.create(
            chapter=chapter_obj,
            name=top_name,
            slug=slugify(f"{chapter_obj.slug}-{top_name}")[:300]
        )

    return level_obj, paper_obj, chapter_obj, topic_obj


# ─────────────────────────────────────────────────────────────────────────────
# 3. FIELD NORMALIZATION & HELPERS
# ─────────────────────────────────────────────────────────────────────────────

ATTEMPT_MAP = {
    'JAN': 'JAN', 'JANUARY': 'JAN', 'JAN.': 'JAN',
    'MAY': 'MAY',
    'SEP': 'SEP', 'SEPT': 'SEP', 'SEPTEMBER': 'SEP', 'SEP.': 'SEP',
    'NOV': 'NOV', 'NOVEMBER': 'NOV', 'NOV.': 'NOV'
}

def normalize_attempt(raw: Any) -> str:
    if not raw:
        return 'MAY'
    s = str(raw).strip().upper()
    return ATTEMPT_MAP.get(s, s[:3])


def normalize_column_name(h: Any) -> str:
    if not h:
        return ''
    s = str(h).strip().lower()
    s = re.sub(r'[^a-z0-9]', '_', s)
    s = re.sub(r'_+', '_', s).strip('_')
    return s


# Canonical columns as per Developer Spec
SPEC_HEADERS = [
    "Group ID", "Qualification", "Level", "Paper", "Chapter", "Topic",
    "Source", "Year", "Attempt", "Section", "Q No.", "Question Type",
    "Marks", "Difficulty", "Status", "Case Scenario Context",
    "Question Text", "Option A", "Option B", "Option C", "Option D",
    "Correct Option", "Answer / Solution", "Tags", "Is Important"
]


# ─────────────────────────────────────────────────────────────────────────────
# 4. TEMPLATE GENERATOR (QBank_Import_Format.xlsx)
# ─────────────────────────────────────────────────────────────────────────────

def generate_qbank_template(template_type: str = 'all') -> Tuple[io.BytesIO, str]:
    """
    Generates QBank Excel Templates conforming to Developer Spec.
    Supports:
      - 'all': Master 3-in-1 format (QBank_Import_Format.xlsx) containing all 3 question types:
               4 orange rows (Case Scenario Q1-Q4), 2 green rows (Descriptive Problem Q3a-b), 1 standalone MCQ (Q15).
      - 'mcq': Dedicated Standalone MCQ template (QBank_MCQ_Template.xlsx) with 3 diverse MCQ sample rows.
      - 'case_scenario': Dedicated Case Scenario template (QBank_Case_Scenario_Template.xlsx) with 4 linked MCQ sub-questions and shared passage.
      - 'descriptive': Dedicated Descriptive/Practical Problem template (QBank_Descriptive_Problem_Template.xlsx) with 2-col and 3-col in-cell tables.
    """
    wb = openpyxl.Workbook()
    t_norm = (template_type or 'all').strip().lower()

    # ── Sheet 1: Instructions ──
    ws_inst = wb.active
    ws_inst.title = "Instructions"
    ws_inst.views.sheetView[0].showGridLines = True

    title_font = Font(name='Segoe UI', size=15, bold=True, color='0F172A')
    sec_font = Font(name='Segoe UI', size=11, bold=True, color='1E3A5F')
    label_font = Font(name='Segoe UI', size=10, bold=True, color='334155')
    val_font = Font(name='Segoe UI', size=10, color='475569')

    if t_norm in ('mcq', '1_mcq', 'mcqs'):
        inst_title = "QuBook — Excel Question Import: Standalone MCQ Guide & Rules"
        filename = "QBank_MCQ_Template.xlsx"
        guide_items = [
            (4, "1. Universal Hierarchy (Any Qualification Stream)", [
                ("Qualification", "Enter qualification (e.g. CA, CMA, CS, UPSC, IT). The system auto-provisions new streams."),
                ("Level, Paper, Chapter, Topic", "Auto-resolves or creates full hierarchy. Questions appear immediately in student practice."),
            ]),
            (8, "2. MCQ Question Format", [
                ("Group ID", "Leave blank for standalone MCQs."),
                ("Question Type", "Enter MCQ."),
                ("Question Text", "The stem/prompt of the multiple-choice question."),
                ("Options A - D", "Provide clear distractor options in Option A, Option B, Option C, and Option D."),
                ("Correct Option", "Enter A, B, C, or D corresponding to the correct answer."),
                ("Answer / Solution", "Detailed explanation, formula step, or statutory reference explaining why the option is correct.")
            ]),
            (16, "3. Blank Keys / Bonus Questions", [
                ("No Correct Option", "If the exam body declared a question ambiguous or gave no correct option, leave Correct Option blank."),
                ("Explanation", "State the rationale (e.g. 'ICAI gave no correct option') in the Answer / Solution column.")
            ]),
            (20, "4. Deduplication & Safety", [
                ("Dedupe Key", "Level + Paper + Source + Year + Q No."),
                ("Re-importing", "Safely skips existing questions without creating duplicates or overwriting existing student records.")
            ])
        ]
    elif t_norm in ('case_scenario', 'scenario', '2_scenario', 'case'):
        inst_title = "QuBook — Excel Question Import: Case Scenario Guide & Rules"
        filename = "QBank_Case_Scenario_Template.xlsx"
        guide_items = [
            (4, "1. Universal Hierarchy (Any Qualification Stream)", [
                ("Qualification", "Enter qualification (e.g. CA, CMA, CS, UPSC, IT). Auto-provisions streams on the fly."),
                ("Level, Paper, Chapter, Topic", "Auto-resolves or creates full curriculum hierarchy."),
            ]),
            (8, "2. Case Scenario Context & Shared Group ID", [
                ("Group ID", "REQUIRED. Enter the same Group ID (e.g. CS-01) for all sub-questions of this scenario."),
                ("Case Scenario Context", "Paste the full common passage/scenario in this column on every sub-question row."),
                ("Question Type", "Enter MCQ for multiple-choice sub-questions, or DESCRIPTIVE for subjective sub-questions.")
            ]),
            (13, "3. Linked Sub-Questions", [
                ("Q No.", "Enter sub-question number (e.g. 1, 2, 3, 4). Each sub-question row holds its own Question Text & Options."),
                ("Options A - D", "Fill distractor options for each MCQ sub-question."),
                ("Correct Option", "Enter A, B, C, or D. If the question has no correct option (bonus), leave this column blank.")
            ]),
            (18, "4. Deduplication & Multi-Part Linking", [
                ("Dedupe Key", "Level + Paper + Source + Year + Q No. + Group ID."),
                ("Atomic Safety", "All sub-questions are linked under the shared scenario parent. Re-importing safely skips existing.")
            ])
        ]
    elif t_norm in ('descriptive', 'problem', '3_problem', 'practical'):
        inst_title = "QuBook — Excel Question Import: Descriptive / Problem Guide & Rules"
        filename = "QBank_Descriptive_Problem_Template.xlsx"
        guide_items = [
            (4, "1. Universal Hierarchy (Any Qualification Stream)", [
                ("Qualification", "Enter qualification (e.g. CA, CMA, CS, UPSC, IT). Generic hierarchy auto-creation."),
                ("Level, Paper, Chapter, Topic", "Automatically maps into curriculum structure."),
            ]),
            (8, "2. Multi-Part Problems & Group ID", [
                ("Group ID", "Enter common identifier (e.g. Q3) for all sub-parts of the same parent question."),
                ("Q No.", "Enter sub-part label (e.g. 3(a), 3(b), or 1(a), 1(b))."),
                ("Question Type", "Enter DESCRIPTIVE.")
            ]),
            (13, "3. In-Cell Tables Syntax ([TABLE]...[/TABLE])", [
                ("Table Syntax", "Wrap tables between [TABLE] and [/TABLE]. First line = headers. Next lines = data rows."),
                ("Delimiter", "Columns separated by pipe symbol '|'."),
                ("Shape Validation", "CRITICAL: Every data row must have the exact same number of columns as the header row."),
                ("Example", "[TABLE]\nParticulars | Amount (₹)\nSalaries | 18,50,000\nProvident Fund | 1,85,000\n[/TABLE]")
            ]),
            (20, "4. Step-by-Step Solutions & Working Notes", [
                ("Answer / Solution", "Place full working notes, journal entries, and solution tables (wrapped in [TABLE]) here.")
            ])
        ]
    else:
        inst_title = "QuBook — Excel Question Import: Master Guide & Rules"
        filename = "QBank_Import_Format.xlsx"
        guide_items = [
            (4, "1. Universal Hierarchy (Every Course, Not Just CA)", [
                ("Qualification", "Enter qualification (e.g. CA, CMA, CS, UPSC, IT). The importer automatically creates new streams."),
                ("Level, Paper, Chapter, Topic", "Full hierarchy is auto-resolved or created. Imported questions become instantly visible to students."),
            ]),
            (8, "2. Question Types & Group ID", [
                ("Question Type", "Enter MCQ or DESCRIPTIVE. Case Scenario is a wrapper expressed via Group ID + Case Scenario Context."),
                ("Group ID", "Blank = standalone question. Same Group ID across rows = one case scenario or one multi-part question."),
                ("Case Scenario Rows", "Put the passage in 'Case Scenario Context'. Each row holds one sub-question and its answer."),
                ("Descriptive Sub-parts", "Rows with same Group ID (e.g. Q3) without context represent sub-parts (e.g. 3(a), 3(b)).")
            ]),
            (14, "3. In-Cell Tables ([TABLE]...[/TABLE])", [
                ("Table Syntax", "Place one or MULTIPLE tables inline wrapped between [TABLE] and [/TABLE] in Context, Question Text, or Answer / Solution."),
                ("Row & Column Delimiter", "First line inside block = header row. New lines = data rows. Columns separated by '|'."),
                ("Shape Validation", "Every data row must have the same number of columns as the header row."),
                ("Example", "[TABLE]\nParticulars | Amount (₹)\nDeferred Tax Assets (Dr.) | 1,20,000\nDeferred Tax Liabilities (Cr.) | 2,10,000\n[/TABLE]")
            ]),
            (20, "4. MCQ Answers & Blank Keys", [
                ("Correct Option", "Enter A, B, C, or D. If ICAI gave no correct option (e.g. Q4 Jan 2025), leave it blank."),
                ("Options A-D", "Fill at least Option A and Option B for MCQ rows.")
            ]),
            (25, "5. Verification & Sample Model Notice", [
                ("Sample Model Only", "The rows in 'Questions' are a SAMPLE MODEL ONLY showing Case Scenarios, MCQs, and Descriptive Problems with [TABLE] blocks."),
                ("Verification Before Publish", "Uploaded Excel/CSV files load into the Admin Approval & Verification Workspace first so you can inspect, edit tables, and publish."),
                ("Dedupe Key", "Level + Paper + Source + Year + Q No. (+ Group ID for sub-parts).")
            ])
        ]

    ws_inst.cell(row=1, column=1, value=inst_title).font = title_font
    ws_inst.cell(row=2, column=1, value="Fill the 'Questions' sheet following the sample model below (Sample Model Only — replace with your questions):").font = val_font
    ws_inst.row_dimensions[1].height = 26
    ws_inst.row_dimensions[2].height = 20

    for start_r, title, rows in guide_items:
        ws_inst.cell(row=start_r, column=1, value=title).font = sec_font
        for off, (lbl, desc) in enumerate(rows, start=1):
            r = start_r + off
            ws_inst.cell(row=r, column=1, value=f"• {lbl}:").font = label_font
            ws_inst.cell(row=r, column=2, value=desc).font = val_font
            ws_inst.row_dimensions[r].height = 20

    ws_inst.column_dimensions['A'].width = 28
    ws_inst.column_dimensions['B'].width = 110

    # ── Sheet 2: Questions ──
    ws_q = wb.create_sheet(title="Questions")
    ws_q.views.sheetView[0].showGridLines = True

    header_font = Font(name='Segoe UI', size=11, bold=True, color='FFFFFF')
    header_fill = PatternFill(start_color='1E3A5F', end_color='1E3A5F', fill_type='solid')
    header_align = Alignment(horizontal='center', vertical='center', wrap_text=True)
    border_thin = Border(
        left=Side(style='thin', color='CBD5E1'),
        right=Side(style='thin', color='CBD5E1'),
        top=Side(style='thin', color='CBD5E1'),
        bottom=Side(style='thin', color='CBD5E1')
    )

    col_widths = [
        12, 14, 18, 22, 22, 20, 12, 8, 10, 10, 10, 16,
        8, 12, 10, 50, 55, 24, 24, 24, 24, 14, 50, 16, 12
    ]

    ws_q.row_dimensions[1].height = 32
    for col_idx, (hdr, width) in enumerate(zip(SPEC_HEADERS, col_widths), start=1):
        cell = ws_q.cell(row=1, column=col_idx, value=hdr)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = header_align
        cell.border = border_thin
        col_letter = get_column_letter(col_idx)
        ws_q.column_dimensions[col_letter].width = max(width, 12)
    ws_q.freeze_panes = 'A2'

    # Sample rows from Spec (Sample Model Only — Case Scenario with [TABLE], Multi-Table Descriptive, Standalone MCQ)
    cs_passage = (
        "The following particulars are stated in the Balance Sheet of Star Limited as on 31st March, 2023:\n"
        "[TABLE]\n"
        "Particulars | Amount\n"
        "Deferred Tax Assets (Dr.) | 1,20,000\n"
        "Deferred Tax Liabilities (Cr.) | 2,10,000\n"
        "[/TABLE]\n"
        "The following transactions were reported during the year 2023-24:\n"
        "1. Depreciation as per accounting records : 12,00,000\n"
        "2. Depreciation as per income tax records : 18,00,000\n"
        "3. Tax Rate : 20%"
    )

    table_q3a = (
        "The following balances were extracted from the ledger of Alpha Ltd. as on 31st March 2025:\n\n"
        "[TABLE]\n"
        "Particulars | Amount (₹)\n"
        "Salaries & Employee Wages | 18,50,000\n"
        "Contribution to Provident Fund | 1,85,000\n"
        "Rent, Rates & Insurance | 4,20,000\n"
        "Audit Fees | 75,000\n"
        "Depreciation on Plant | 3,10,000\n"
        "[/TABLE]\n\n"
        "Additional Breakup of Other Payables:\n"
        "[TABLE]\n"
        "Particulars | Amount (₹)\n"
        "Outstanding Bonus | 1,50,000\n"
        "Staff Welfare Expense | 65,000\n"
        "[/TABLE]\n\n"
        "You are required to calculate the total Employee Benefit Expense as per Schedule III of Companies Act, 2013."
    )

    ans_q3a = (
        "Calculation of Employee Benefit Expense as per Schedule III:\n\n"
        "[TABLE]\n"
        "Particulars | Amount (₹)\n"
        "Salaries & Employee Wages | 18,50,000\n"
        "Contribution to Provident Fund | 1,85,000\n"
        "Outstanding Bonus | 1,50,000\n"
        "Staff Welfare Expense | 65,000\n"
        "Total Employee Benefit Expense | 22,50,000\n"
        "[/TABLE]\n\n"
        "Working Notes — Excluded Items:\n"
        "[TABLE]\n"
        "Particulars | Schedule III Head | Amount (₹)\n"
        "Rent, Rates & Insurance | Other Expenses | 4,20,000\n"
        "Audit Fees | Other Expenses | 75,000\n"
        "Depreciation on Plant | Depreciation & Amortisation | 3,10,000\n"
        "[/TABLE]"
    )

    table_q3b = (
        "Pass necessary journal entries in the books of Alpha Ltd. for provision of employee benefit expenses and tax deduction at source:\n\n"
        "[TABLE]\n"
        "Date | Transaction Details | Gross Amount (₹)\n"
        "31-03-2025 | Outstanding Salaries payable to staff | 2,50,000\n"
        "31-03-2025 | TDS on Professional Consultancy @ 10% | 50,000\n"
        "[/TABLE]"
    )

    ans_q3b = (
        "Journal Entries in the books of Alpha Ltd.:\n\n"
        "[TABLE]\n"
        "Date | Account Head | Dr Amount (₹) | Cr Amount (₹)\n"
        "31-03-2025 | Salaries & Wages A/c Dr. | 2,50,000 | -\n"
        "31-03-2025 | To Outstanding Salaries A/c | - | 2,50,000\n"
        "31-03-2025 | Legal & Professional Fees A/c Dr. | 50,000 | -\n"
        "31-03-2025 | To TDS Payable A/c | - | 5,000\n"
        "31-03-2025 | To Consultant Payable A/c | - | 45,000\n"
        "[/TABLE]"
    )

    table_q6_eps = (
        "(Or - alternative to Q6(a))\n\n"
        "From the following information, compute Basic and Diluted Earnings Per Share (EPS) of Alpha Ltd. as per AS 20:\n\n"
        "[TABLE]\n"
        "Particulars | ₹\n"
        "Net Profit for the year 2024-2025 | 22,00,000\n"
        "10% Convertible Debentures of ₹ 100 each | 10,00,000\n"
        "Number of equity shares of ₹ 10 each | 5,00,000\n"
        "Rate of Income Tax | 30%\n"
        "Conversion terms: Each debenture is convertible into 2 equity shares | -\n"
        "[/TABLE]"
    )

    ans_q6_eps = (
        "Working Notes & Computation of Basic and Diluted EPS as per AS 20:\n\n"
        "[TABLE]\n"
        "Particulars | Basic EPS | Diluted EPS\n"
        "Net Profit attributable to Equity Shareholders (₹) | 22,00,000 | 22,70,000\n"
        "Number of Equity Shares | 5,00,000 | 7,00,000\n"
        "Earnings Per Share (EPS) (₹) | 4.40 | 3.24\n"
        "[/TABLE]\n\n"
        "Working Notes:\n"
        "1. Number of convertible debentures = ₹ 10,00,000 / ₹ 100 = 10,000 debentures.\n"
        "2. Additional equity shares on conversion = 10,000 * 2 = 20,000 shares (or 2,00,000 shares). Total shares for Diluted EPS = 5,00,000 + 2,00,000 = 7,00,000 shares.\n"
        "3. Debenture Interest = ₹ 10,00,000 * 10% = ₹ 1,00,000.\n"
        "4. Net interest saved after tax = ₹ 1,00,000 * (1 - 0.30) = ₹ 70,000.\n"
        "5. Adjusted Net Profit for Diluted EPS = ₹ 22,00,000 + ₹ 70,000 = ₹ 22,70,000.\n"
        "6. Basic EPS = ₹ 22,00,000 / 5,00,000 = ₹ 4.40 per share.\n"
        "7. Diluted EPS = ₹ 22,70,000 / 7,00,000 = ₹ 3.24 per share."
    )

    cs_sample_rows = [
        [
            "CS-01", "CA", "CA Intermediate", "Advanced Accounting", "AS 22", "Practical Problems",
            "Suggested Answers", "2025", "JAN", "Part I", "1", "MCQ", 2, "MEDIUM", "PUBLISHED",
            cs_passage,
            "What would be the value of the Deferred Tax Assets as on 31-03-2024?",
            "1,52,000", "3,30,000", "1,23,600", "4,50,000",
            "C", "Sample Model Only: DTA calculation based on timing differences at 20% tax rate.", "AS 22, Deferred Tax Assets", "Yes"
        ],
        [
            "CS-01", "CA", "CA Intermediate", "Advanced Accounting", "AS 22", "Practical Problems",
            "Suggested Answers", "2025", "JAN", "Part I", "2", "MCQ", 2, "MEDIUM", "PUBLISHED",
            cs_passage,
            "What would be the value of the Deferred Tax Liabilities as on 31-03-2024?",
            "1,23,600", "3,30,000", "1,52,000", "1,20,000",
            "B", "Sample Model Only: Opening DTL ₹2,10,000 + Additional timing difference ₹1,20,000 = ₹3,30,000.", "AS 22, Deferred Tax Liabilities", "No"
        ],
    ]

    desc_sample_rows = [
        [
            "Q3", "CA", "CA Intermediate", "Advanced Accounting", "Financial Statements of Companies", "Practical Problems",
            "PYQ", "2025", "JAN", "Part II", "3(a)", "DESCRIPTIVE", 5, "MEDIUM", "ACTIVE",
            "",
            table_q3a,
            "", "", "", "",
            "", ans_q3a, "Schedule III, Employee Benefit", "Yes"
        ],
        [
            "Q3", "CA", "CA Intermediate", "Advanced Accounting", "Financial Statements of Companies", "Practical Problems",
            "PYQ", "2025", "JAN", "Part II", "3(b)", "DESCRIPTIVE", 5, "MEDIUM", "ACTIVE",
            "",
            table_q3b,
            "", "", "", "",
            "", ans_q3b, "Journal Entries, TDS", "No"
        ],
        [
            "Q6", "CA", "CA Intermediate", "Advanced Accounting", "AS 20 Earnings Per Share", "Practical Problems",
            "PYQ", "2025", "JAN", "Part II", "6(a)", "DESCRIPTIVE", 5, "MEDIUM", "ACTIVE",
            "",
            table_q6_eps,
            "", "", "", "",
            "", ans_q6_eps, "AS 20, EPS, Basic EPS, Diluted EPS", "Yes"
        ],
    ]

    mcq_sample_rows = [
        [
            "", "CA", "CA Intermediate", "Advanced Accounting", "AS 16 Borrowing Costs", "MCQ Practice",
            "RTP", "2025", "JAN", "Part I", "15", "MCQ", 1, "MEDIUM", "ACTIVE",
            "",
            "As per AS 16, capitalization of borrowing costs should be suspended during:",
            "Extended periods in which active development of qualifying asset is interrupted",
            "Temporary delays that are a necessary part of the process of getting an asset ready",
            "Periods when substantial technical and administrative work is being carried out",
            "The construction phase when minor adjustments are underway",
            "A", "According to AS 16 paragraph 17, capitalization of borrowing costs should be suspended during extended periods of interruption.", "AS 16, Borrowing Costs", "No"
        ],
        [
            "", "CA", "CA Intermediate", "Advanced Accounting", "AS 2 Valuation of Inventories", "MCQ Practice",
            "MTP", "2025", "JAN", "Part I", "16", "MCQ", 2, "MEDIUM", "ACTIVE",
            "",
            "A trader purchased goods costing ₹ 5,00,000. At the year-end, the estimated selling price is ₹ 5,10,000 and estimated selling expenses are ₹ 30,000. What is the value of inventory as per AS 2?",
            "₹ 5,00,000", "₹ 4,80,000", "₹ 5,10,000", "₹ 4,70,000",
            "B", "As per AS 2, inventory is valued at lower of Cost (₹ 5,00,000) and Net Realizable Value (₹ 5,10,000 - ₹ 30,000 = ₹ 4,80,000). Hence, ₹ 4,80,000.", "AS 2, Inventories", "Yes"
        ],
        [
            "", "CA", "CA Intermediate", "Advanced Accounting", "Financial Statements of Companies", "MCQ Practice",
            "PYQ", "2024", "NOV", "Part I", "17", "MCQ", 1, "EASY", "ACTIVE",
            "",
            "Under Schedule III Part I of Companies Act 2013, Proposed Dividend declared after the balance sheet date is shown as:",
            "Short-term Provision", "Other Current Liability", "Contingent Liability in Notes to Accounts", "Appropriation from General Reserve",
            "C", "As per AS 4 (Revised) and Schedule III, dividend declared after the balance sheet date is not recognized as a liability, but disclosed in the Notes to Accounts as a Contingent Liability.", "Schedule III, Dividends", "No"
        ]
    ]

    orange_fill = PatternFill(start_color='FFEDD5', end_color='FFEDD5', fill_type='solid') # Soft orange
    green_fill  = PatternFill(start_color='DCFCE7', end_color='DCFCE7', fill_type='solid') # Soft green
    regular_font = Font(name='Segoe UI', size=10)
    left_align   = Alignment(horizontal='left', vertical='top', wrap_text=True)
    center_align = Alignment(horizontal='center', vertical='top', wrap_text=True)

    # Determine which rows and fills to render
    if t_norm in ('mcq', '1_mcq', 'mcqs'):
        sample_rows_to_render = [(r, None) for r in mcq_sample_rows]
    elif t_norm in ('case_scenario', 'scenario', '2_scenario', 'case'):
        sample_rows_to_render = [(r, orange_fill) for r in cs_sample_rows]
    elif t_norm in ('descriptive', 'problem', '3_problem', 'practical'):
        sample_rows_to_render = [(r, green_fill) for r in desc_sample_rows]
    else:
        sample_rows_to_render = (
            [(r, orange_fill) for r in cs_sample_rows] +
            [(r, green_fill) for r in desc_sample_rows] +
            [(mcq_sample_rows[0], None)]
        )

    for r_idx, (row_data, row_fill) in enumerate(sample_rows_to_render, start=2):
        ws_q.row_dimensions[r_idx].height = 28
        for c_idx, val in enumerate(row_data, start=1):
            cell = ws_q.cell(row=r_idx, column=c_idx, value=val)
            cell.font = regular_font
            cell.border = border_thin
            if row_fill:
                cell.fill = row_fill
            # Align text columns left, IDs/codes center
            if c_idx in (16, 17, 18, 19, 20, 21, 23, 24):
                cell.alignment = left_align
            else:
                cell.alignment = center_align

    buffer = io.BytesIO()
    wb.save(buffer)
    buffer.seek(0)
    return buffer, filename


# ─────────────────────────────────────────────────────────────────────────────
# 5. ROBUST BULK EXCEL IMPORTER (DJANGO / DRF)
# ─────────────────────────────────────────────────────────────────────────────

def parse_excel_file_to_rows(
    file_obj: Any,
    defaults: Optional[Dict[str, Any]] = None
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], Optional[str]]:
    """
    Parses any uploaded Excel workbook (.xlsx, .xls) or CSV (.csv) into structured, validated data rows.
    Handles multi-sheet workbooks, alias matching, table shape validation, and attempt normalization.
    Optional `defaults` supplies fallback or override classification/source metadata from the Admin UI.
    Returns: (data_rows, error_rows, fatal_error_string)
    """
    defaults = defaults or {}
    override_cls = str(defaults.get('override_classification') or '').strip().lower() in ('true', '1', 'yes')
    file_name = (getattr(file_obj, 'name', '') or '').lower()
    raw_sheets: List[Tuple[str, List[Tuple[Any, ...]]]] = []

    def _try_parse_csv() -> Optional[List[Tuple[Any, ...]]]:
        try:
            if hasattr(file_obj, 'seek'):
                file_obj.seek(0)
            raw_bytes = file_obj.read()
            if isinstance(raw_bytes, str):
                text = raw_bytes
            else:
                try:
                    text = raw_bytes.decode('utf-8-sig')
                except UnicodeDecodeError:
                    text = raw_bytes.decode('latin-1')
            reader = csv.reader(io.StringIO(text))
            return [tuple(r) for r in reader]
        except Exception:
            return None

    if file_name.endswith('.csv'):
        csv_rows = _try_parse_csv()
        if csv_rows is None:
            return [], [], 'Invalid CSV file. Please upload a valid UTF-8 .csv or .xlsx file.'
        raw_sheets = [('Questions', csv_rows)]
    else:
        try:
            if hasattr(file_obj, 'seek'):
                file_obj.seek(0)
            wb = openpyxl.load_workbook(file_obj, data_only=True)
            # Identify target data sheets:
            # 1. Prefer sheet explicitly named 'questions'
            target_sheets = []
            for name in wb.sheetnames:
                if name.strip().lower() == 'questions':
                    target_sheets = [wb[name]]
                    break

            # 2. Otherwise collect all non-instruction sheets
            if not target_sheets:
                target_sheets = [
                    wb[name] for name in wb.sheetnames
                    if not any(k in name.strip().lower() for k in ('instruct', 'guide', 'help', 'readme'))
                ]

            # 3. Fallback to active sheet
            if not target_sheets:
                target_sheets = [wb.active]

            raw_sheets = [(ws.title, list(ws.iter_rows(values_only=True))) for ws in target_sheets]
        except Exception as e:
            # Fallback: try parsing as CSV in case file has no .csv extension
            csv_rows = _try_parse_csv()
            if csv_rows and len(csv_rows) > 1:
                raw_sheets = [('Questions', csv_rows)]
            else:
                return [], [], f'Invalid Excel/CSV file: {str(e)}. Please upload a valid .xlsx or .csv file.'

    # Map aliases for flexible header detection
    aliases = {
        'group_id': ['group_id', 'group', 'scenario_id', 'case_scenario_id', 'case_id', 'group_no'],
        'qualification': ['qualification', 'stream', 'course_category', 'board', 'exam_board', 'program_type', 'qual'],
        'level': ['level', 'course', 'course_level', 'exam_level', 'level_name', 'course_name', 'class', 'grade', 'program', 'stage'],
        'paper': ['paper', 'exam_paper', 'subject', 'subject_name', 'paper_name', 'sub', 'course_subject'],
        'chapter': ['chapter', 'exam_chapter', 'unit', 'module', 'chapter_name', 'topic_chapter', 'lesson', 'ch'],
        'topic': ['topic', 'exam_topic', 'sub_topic', 'topic_name', 'concept', 'subtopic', 'section_name'],
        'source': ['source', 'exam_source', 'origin', 'exam_type', 'material_type', 'source_type', 'question_source', 'paper_source'],
        'year': ['year', 'exam_year', 'session_year', 'yr'],
        'attempt': ['attempt', 'exam_attempt', 'month', 'session', 'exam_session', 'att'],
        'section': ['section', 'part', 'group_section', 'sec'],
        'q_no': ['q_no', 'question_no', 'qno', 'sub_q_no', 'q_num', 'question_number', 'q', 'id', 'sl_no', 's_no', 'sno', 'no', 'number', 'item_no'],
        'question_type': ['question_type', 'type', 'q_type', 'format', 'question_format', 'item_type'],
        'marks': ['marks', 'mark', 'weightage', 'score', 'points', 'max_marks'],
        'difficulty': ['difficulty', 'level_difficulty', 'difficulty_level', 'diff'],
        'status': ['status', 'review_status'],
        'case_scenario_context': ['case_scenario_context', 'case_passage', 'scenario_passage', 'passage', 'context', 'scenario_text', 'case_study', 'case_study_text', 'scenario', 'case_context', 'case'],
        'question_text': ['question_text', 'question', 'stem', 'problem', 'question_statement', 'statement', 'problem_statement', 'text', 'desc', 'description', 'prompt', 'item_text'],
        'option_a': ['option_a', 'a', 'opt_a', 'option_1', 'opt_1', 'choice_a', 'choice_1', 'opt1', 'optiona'],
        'option_b': ['option_b', 'b', 'opt_b', 'option_2', 'opt_2', 'choice_b', 'choice_2', 'opt2', 'optionb'],
        'option_c': ['option_c', 'c', 'opt_c', 'option_3', 'opt_3', 'choice_c', 'choice_3', 'opt3', 'optionc'],
        'option_d': ['option_d', 'd', 'opt_d', 'option_4', 'opt_4', 'choice_d', 'choice_4', 'opt4', 'optiond'],
        'correct_option': ['correct_option', 'correct_answer', 'answer_key', 'correct', 'key', 'correct_choice', 'answer_opt', 'ans_key', 'correct_opt', 'ans', 'right_answer'],
        'answer_solution': ['answer_solution', 'answer', 'solution', 'model_answer', 'suggested_answer', 'ans', 'sol', 'official_answer', 'key_solution', 'explanation', 'working_notes'],
        'tags': ['tags', 'tag', 'keywords', 'labels'],
        'is_important': ['is_important', 'important', 'star', 'featured']
    }

    # Parse rows into raw data
    data_rows = []
    error_rows = []

    for sheet_title, raw_rows in raw_sheets:
        if not raw_rows:
            continue

        # Find header row
        header_idx = 0
        while header_idx < len(raw_rows) and not any(raw_rows[header_idx]):
            header_idx += 1
        if header_idx >= len(raw_rows):
            continue

        raw_headers = raw_rows[header_idx]
        header_map = {}
        for c_i, h in enumerate(raw_headers):
            if h is not None:
                norm_h = normalize_column_name(h)
                if norm_h:
                    header_map[norm_h] = c_i

        resolved_cols: Dict[str, Optional[int]] = {}
        for canon, alt_list in aliases.items():
            found = None
            for alt in alt_list:
                if alt in header_map:
                    found = header_map[alt]
                    break
            resolved_cols[canon] = found

        # Smart fallback for question text column if named non-standardly
        if resolved_cols.get('question_text') is None and resolved_cols.get('case_scenario_context') is None:
            for h_norm, c_idx in header_map.items():
                if any(w in h_norm for w in ('question', 'problem', 'stem', 'statement', 'scenario', 'passage', 'text', 'prompt', 'desc')):
                    resolved_cols['question_text'] = c_idx
                    break

        # Only block if no question text / scenario context column can be identified at all
        if resolved_cols.get('question_text') is None and resolved_cols.get('case_scenario_context') is None:
            if len(raw_sheets) == 1:
                return [], [], f'Missing required "Question Text" column in sheet "{sheet_title}". Please ensure your file has a Question, Question Text, or Statement column.'
            continue

        # Helper to extract cell value
        def get_val(r_vals: Tuple, canon: str, default: str = '', cols=resolved_cols) -> str:
            c_i = cols.get(canon)
            if c_i is not None and c_i < len(r_vals) and r_vals[c_i] is not None:
                v = str(r_vals[c_i]).strip()
                return '' if v.lower() in ('none', 'null', 'nan') else v
            return default

        for r_offset, r_vals in enumerate(raw_rows[header_idx + 1:], start=header_idx + 2):
            if not any(r_vals):
                continue

            row_num = r_offset
            q_text = get_val(r_vals, 'question_text')
            context_raw = get_val(r_vals, 'case_scenario_context')

            # Skip completely empty rows
            if not q_text and not context_raw:
                continue

            q_no = get_val(r_vals, 'q_no')
            if not q_no:
                q_no = f"Q{row_num - header_idx - 1}"

            opt_a = get_val(r_vals, 'option_a')
            opt_b = get_val(r_vals, 'option_b')
            opt_c = get_val(r_vals, 'option_c')
            opt_d = get_val(r_vals, 'option_d')

            q_type_raw = get_val(r_vals, 'question_type').upper()
            if not q_type_raw:
                if opt_a or opt_b:
                    q_type_raw = 'MCQ'
                elif context_raw and not q_text:
                    q_type_raw = 'CASE_SCENARIO'
                else:
                    q_type_raw = 'NORMAL'

            def _pick_meta(excel_val: str, default_key: str, hard_fallback: str) -> str:
                ui_val = str(defaults.get(default_key) or '').strip()
                if override_cls and ui_val:
                    return ui_val
                if excel_val:
                    return excel_val
                return ui_val or hard_fallback

            # Smart defaults for missing hierarchy (prefers Admin UI Classification when selected)
            qual = _pick_meta(get_val(r_vals, 'qualification'), 'qualification', 'CA')
            level = _pick_meta(get_val(r_vals, 'level'), 'level', 'CA Intermediate')
            paper = _pick_meta(get_val(r_vals, 'paper'), 'paper', 'Advanced Accounting')
            chapter = _pick_meta(get_val(r_vals, 'chapter'), 'chapter', 'General / Comprehensive')
            topic = _pick_meta(get_val(r_vals, 'topic'), 'topic', 'General Practice')
            raw_source = get_val(r_vals, 'source')
            source = _pick_meta(raw_source, 'source', 'PYQ')
            year = _pick_meta(get_val(r_vals, 'year'), 'year', '2025')

            # Question Type normalization: MCQ or DESCRIPTIVE (or CASE_SCENARIO header)
            q_type = 'MCQ' if 'MCQ' in q_type_raw else ('CASE_SCENARIO' if 'SCENARIO' in q_type_raw else 'DESCRIPTIVE')

            # Attempt normalization
            raw_att = get_val(r_vals, 'attempt')
            ui_att = str(defaults.get('attempt') or '').strip()
            if override_cls and ui_att:
                attempt = normalize_attempt(ui_att)
            elif raw_att:
                attempt = normalize_attempt(raw_att)
            elif ui_att:
                attempt = normalize_attempt(ui_att)
            else:
                attempt = 'JAN'

            # Correct Option
            correct_opt = get_val(r_vals, 'correct_option').upper()

            # MCQ Validation
            if q_type == 'MCQ':
                filled_opts = {k: v for k, v in [('A', opt_a), ('B', opt_b), ('C', opt_c), ('D', opt_d)] if v}
                if len(filled_opts) >= 2 and correct_opt and correct_opt not in filled_opts:
                    m = re.search(r'[A-D]', correct_opt)
                    if m and m.group(0) in filled_opts:
                        correct_opt = m.group(0)

            # Table shape validation on Question Text and Answer / Solution
            q_text_clean, q_tables, t_err1 = split_text_and_tables(q_text, row_num, "Question Table")
            if t_err1:
                error_rows.append(t_err1)
                continue

            ans_raw = get_val(r_vals, 'answer_solution')
            ans_clean, ans_tables, t_err2 = split_text_and_tables(ans_raw, row_num, "Answer Table")
            if t_err2:
                error_rows.append(t_err2)
                continue

            # Table shape on Case Scenario Context if present
            context_clean, context_tables, t_err3 = split_text_and_tables(context_raw, row_num, "Case Scenario Context Table")
            if t_err3:
                error_rows.append(t_err3)
                continue

            # Marks parsing
            marks_raw = get_val(r_vals, 'marks')
            try:
                marks = int(float(marks_raw)) if marks_raw else (1 if q_type == 'MCQ' else 4)
            except Exception:
                marks = 1 if q_type == 'MCQ' else 4

            # Difficulty & Status
            diff = get_val(r_vals, 'difficulty', 'MEDIUM').upper()
            if diff not in ('EASY', 'MEDIUM', 'HARD', 'NONE'):
                diff = 'MEDIUM'

            status = get_val(r_vals, 'status', 'ACTIVE').upper()
            if status not in ('ACTIVE', 'PUBLISHED', 'DRAFT', 'ARCHIVED'):
                status = 'ACTIVE'

            group_id = get_val(r_vals, 'group_id')
            section = get_val(r_vals, 'section')
            tags = get_val(r_vals, 'tags')
            is_imp = get_val(r_vals, 'is_important').lower() in ('yes', 'true', '1')

            data_rows.append({
                'row_num': row_num,
                'group_id': group_id,
                'qualification': qual,
                'level': level,
                'paper': paper,
                'chapter': chapter,
                'topic': topic,
                'source': source,
                'has_explicit_source': bool(raw_source),
                'year': year,
                'attempt': attempt,
                'section': section,
                'q_no': q_no,
                'question_type': q_type,
                'marks': marks,
                'difficulty': diff,
                'status': status,
                'context': context_clean,
                'context_tables': context_tables,
                'question_text': q_text_clean,
                'question_tables': q_tables,
                'opt_a': opt_a,
                'opt_b': opt_b,
                'opt_c': opt_c,
                'opt_d': opt_d,
                'correct_opt': correct_opt,
                'answer_text': ans_clean,
                'answer_tables': ans_tables,
                'tags': tags,
                'is_important': is_imp
            })

    return data_rows, error_rows, None


def import_questions_from_excel(file_obj: Any, user: Any) -> Dict[str, Any]:
    """
    Master Excel Importer conforming to Developer Spec (Direct Bulk Publishing):
    - Uses parse_excel_file_to_rows to process worksheets.
    - Resolves/creates hierarchy: Qualification -> Level -> Paper -> Chapter -> Topic.
    - Atomically creates SubjectiveQuestion, SubQuestion, QuestionOption, Answer records.
    - Deduplicates against existing questions.
    """
    data_rows, error_rows, fatal_error = parse_excel_file_to_rows(file_obj)
    if fatal_error:
        return {'success': False, 'error': fatal_error}

    skipped_rows = []

    if not data_rows:
        return {
            'success': False,
            'created_count': 0,
            'skipped_count': 0,
            'error_count': len(error_rows),
            'skipped_rows': [],
            'error_rows': error_rows,
            'message': f"Import aborted with {len(error_rows)} validation error(s)." if error_rows else "The uploaded Excel file contains no valid question rows."
        }

    # ── Grouping Buffer ──
    # Blank Group ID = standalone question (own group)
    # Same Group ID = grouped unit (Case Scenario or Multi-part Question)
    grouped_units: List[List[Dict[str, Any]]] = []
    current_named_groups: Dict[str, List[Dict[str, Any]]] = {}

    for row in data_rows:
        gid = row['group_id']
        if not gid:
            # Standalone question
            grouped_units.append([row])
        else:
            if gid not in current_named_groups:
                current_named_groups[gid] = []
                grouped_units.append(current_named_groups[gid])
            current_named_groups[gid].append(row)

    created_count = 0
    scenarios_created = 0
    problems_created = 0
    mcqs_created = 0

    # ── Process Each Group Inside Atomic Transactions ──
    for group in grouped_units:
        if not group:
            continue

        first_r = group[0]
        group_id = first_r['group_id']
        level_name = first_r['level']
        paper_name = first_r['paper']
        source = first_r['source']
        year = first_r['year']
        q_no_target = group_id if group_id else first_r['q_no']

        # ── Deduplication Check (Spec Page 7) ──
        # Dedupe key = Level + Paper + Source + Year + Q No. (+ Group ID)
        dedupe_qs = SubjectiveQuestion.objects.filter(
            icai_topic__chapter__paper__level__name__iexact=level_name,
            icai_topic__chapter__paper__name__iexact=paper_name,
            source__iexact=source,
            year=year
        )
        if group_id:
            dedupe_qs = dedupe_qs.filter(q_no__iexact=group_id)
        else:
            dedupe_qs = dedupe_qs.filter(q_no__iexact=q_no_target)

        if dedupe_qs.exists():
            skipped_rows.append({
                "row": first_r['row_num'],
                "reason": f"Duplicate question: Level '{level_name}', Paper '{paper_name}', Source '{source}', Year '{year}', Q No '{q_no_target}' already exists."
            })
            continue

        try:
            with transaction.atomic():
                # 1. Resolve Hierarchy
                level_obj, paper_obj, chapter_obj, topic_obj = resolve_or_create_hierarchy(
                    qualification=first_r['qualification'],
                    level_name=level_name,
                    paper_name=paper_name,
                    chapter_name=first_r['chapter'],
                    topic_name=first_r['topic']
                )

                has_scenario_context = any(bool(r['context']) for r in group)

                if has_scenario_context and group_id:
                    # ─────────────────────────────────────────────────────────────
                    # CASE SCENARIO (Shared passage + linked sub-questions)
                    # ─────────────────────────────────────────────────────────────
                    passage = ''
                    passage_tables = []
                    for r in group:
                        if r['context'] and len(r['context']) > len(passage):
                            passage = r['context']
                            passage_tables = r['context_tables']

                    if not passage:
                        passage = f"Case Scenario {group_id}"

                    sub_marks_total = sum(r['marks'] for r in group if r['question_type'] != 'CASE_SCENARIO') or 2

                    parent_q = SubjectiveQuestion.objects.create(
                        question_type='CASE_SCENARIO',
                        q_no=group_id,
                        question_text=passage,
                        case_scenario_passage=passage,
                        table_data=json.dumps(passage_tables) if passage_tables else None,
                        marks=sub_marks_total,
                        difficulty=first_r['difficulty'],
                        status=first_r['status'],
                        source=source,
                        year=year,
                        attempt=first_r['attempt'],
                        section=first_r['section'],
                        tags=first_r['tags'],
                        is_important=first_r['is_important'],
                        icai_topic=topic_obj,
                        chapter=chapter_obj,
                        created_by=user
                    )

                    scenario_obj = Scenario.objects.create(
                        parent_question=parent_q,
                        scenario_text=passage,
                        table_data=json.dumps(passage_tables) if passage_tables else None
                    )
                    parent_q.scenario = scenario_obj
                    parent_q.save(update_fields=['scenario'])

                    # Process each sub-question row
                    for r in group:
                        if r['question_type'] == 'CASE_SCENARIO':
                            # Header row carrying combined scenario answer
                            parent_q.correct_answer = r['answer_text']
                            parent_q.answer_table_data = json.dumps(r['answer_tables']) if r['answer_tables'] else None
                            parent_q.save(update_fields=['correct_answer', 'answer_table_data'])
                            if r['answer_text']:
                                Answer.objects.create(
                                    question=parent_q,
                                    answer_content=r['answer_text'],
                                    matching_status='matched'
                                )
                            continue

                        sub_q_no = r['q_no']
                        is_mcq = (r['question_type'] == 'MCQ')
                        correct_opt_letter = r['correct_opt']
                        correct_ans_val = (f"Option {correct_opt_letter}" if correct_opt_letter else "") if is_mcq else (r['answer_text'] or "")

                        # Child SubjectiveQuestion
                        child_q = SubjectiveQuestion.objects.create(
                            parent_question=parent_q,
                            scenario=scenario_obj,
                            question_type='MCQ' if is_mcq else 'NORMAL',
                            q_no=sub_q_no,
                            sub_question_number=sub_q_no,
                            question_text=r['question_text'],
                            table_data=json.dumps(r['question_tables']) if r['question_tables'] else None,
                            correct_answer=correct_ans_val,
                            explanation=r['answer_text'] or "",
                            answer_table_data=json.dumps(r['answer_tables']) if r['answer_tables'] else None,
                            marks=r['marks'],
                            difficulty=r['difficulty'],
                            status=r['status'],
                            source=source,
                            year=year,
                            attempt=r['attempt'],
                            section=r['section'],
                            tags=r['tags'],
                            is_important=r['is_important'],
                            icai_topic=topic_obj,
                            chapter=chapter_obj,
                            created_by=user
                        )

                        # SubQuestion record
                        sub_q = SubQuestion.objects.create(
                            parent_question=parent_q,
                            scenario=scenario_obj,
                            identifier=sub_q_no,
                            sub_question_number=sub_q_no,
                            question_text=r['question_text'],
                            question_type='MCQ' if is_mcq else 'NORMAL',
                            marks=r['marks'],
                            correct_answer=correct_ans_val,
                            table_data=json.dumps(r['question_tables']) if r['question_tables'] else None,
                            answer_table_data=json.dumps(r['answer_tables']) if r['answer_tables'] else None,
                            matching_status='matched'
                        )

                        # MCQ Options attached to both child question and sub-question
                        if is_mcq:
                            opts = [('A', r['opt_a']), ('B', r['opt_b']), ('C', r['opt_c']), ('D', r['opt_d'])]
                            for ltr, text in opts:
                                if text:
                                    is_corr = (ltr == correct_opt_letter if correct_opt_letter else False)
                                    QuestionOption.objects.create(
                                        question=child_q,
                                        sub_question=sub_q,
                                        text=text,
                                        is_correct=is_corr,
                                        order=ord(ltr) - ord('A') + 1
                                    )

                        # Answer record for the sub-question
                        ans_content = r['answer_text'] or (f"Correct Option: {correct_opt_letter}" if correct_opt_letter else "")
                        Answer.objects.create(
                            question=parent_q,
                            sub_question=sub_q,
                            answer_content=ans_content,
                            matching_status='matched'
                        )

                    scenarios_created += 1
                    created_count += 1

                elif len(group) > 1 and group_id:
                    # ─────────────────────────────────────────────────────────────
                    # MULTI-PART QUESTION (e.g. 3(a), 3(b))
                    # ─────────────────────────────────────────────────────────────
                    total_marks = sum(r['marks'] for r in group) or 5

                    parent_q = SubjectiveQuestion.objects.create(
                        question_type='NORMAL',
                        q_no=group_id,
                        question_text=f"Question {group_id}",
                        marks=total_marks,
                        difficulty=first_r['difficulty'],
                        status=first_r['status'],
                        source=source,
                        year=year,
                        attempt=first_r['attempt'],
                        section=first_r['section'],
                        tags=first_r['tags'],
                        is_important=first_r['is_important'],
                        icai_topic=topic_obj,
                        chapter=chapter_obj,
                        created_by=user
                    )

                    for r in group:
                        part_no = r['q_no']
                        is_mcq = (r['question_type'] == 'MCQ')
                        correct_opt_letter = r['correct_opt']
                        correct_ans_val = (f"Option {correct_opt_letter}" if correct_opt_letter else "") if is_mcq else (r['answer_text'] or "")

                        child_q = SubjectiveQuestion.objects.create(
                            parent_question=parent_q,
                            question_type='MCQ' if is_mcq else 'NORMAL',
                            q_no=part_no,
                            sub_question_number=part_no,
                            question_text=r['question_text'],
                            table_data=json.dumps(r['question_tables']) if r['question_tables'] else None,
                            correct_answer=correct_ans_val,
                            explanation=r['answer_text'] or "",
                            answer_table_data=json.dumps(r['answer_tables']) if r['answer_tables'] else None,
                            marks=r['marks'],
                            difficulty=r['difficulty'],
                            status=r['status'],
                            source=source,
                            year=year,
                            attempt=r['attempt'],
                            section=r['section'],
                            tags=r['tags'],
                            is_important=r['is_important'],
                            icai_topic=topic_obj,
                            chapter=chapter_obj,
                            created_by=user
                        )

                        sub_q = SubQuestion.objects.create(
                            parent_question=parent_q,
                            identifier=part_no,
                            sub_question_number=part_no,
                            question_text=r['question_text'],
                            question_type='MCQ' if is_mcq else 'NORMAL',
                            marks=r['marks'],
                            correct_answer=correct_ans_val,
                            table_data=json.dumps(r['question_tables']) if r['question_tables'] else None,
                            answer_table_data=json.dumps(r['answer_tables']) if r['answer_tables'] else None,
                            matching_status='matched'
                        )

                        if is_mcq:
                            opts = [('A', r['opt_a']), ('B', r['opt_b']), ('C', r['opt_c']), ('D', r['opt_d'])]
                            for ltr, text in opts:
                                if text:
                                    is_corr = (ltr == correct_opt_letter if correct_opt_letter else False)
                                    QuestionOption.objects.create(
                                        question=child_q,
                                        sub_question=sub_q,
                                        text=text,
                                        is_correct=is_corr,
                                        order=ord(ltr) - ord('A') + 1
                                    )

                        ans_content = r['answer_text'] or (f"Correct Option: {correct_opt_letter}" if correct_opt_letter else "")
                        Answer.objects.create(
                            question=parent_q,
                            sub_question=sub_q,
                            answer_content=ans_content,
                            matching_status='matched'
                        )

                    problems_created += 1
                    created_count += 1

                else:
                    # ─────────────────────────────────────────────────────────────
                    # STANDALONE QUESTION (One row, e.g. Q15)
                    # ─────────────────────────────────────────────────────────────
                    r = first_r
                    is_mcq = (r['question_type'] == 'MCQ')
                    correct_opt_letter = r['correct_opt']
                    correct_ans_val = (f"Option {correct_opt_letter}" if correct_opt_letter else "") if is_mcq else (r['answer_text'] or "")

                    q = SubjectiveQuestion.objects.create(
                        question_type='MCQ' if is_mcq else 'NORMAL',
                        q_no=r['q_no'],
                        question_text=r['question_text'],
                        table_data=json.dumps(r['question_tables']) if r['question_tables'] else None,
                        correct_answer=correct_ans_val,
                        explanation=r['answer_text'] or "",
                        answer_table_data=json.dumps(r['answer_tables']) if r['answer_tables'] else None,
                        marks=r['marks'],
                        difficulty=r['difficulty'],
                        status=r['status'],
                        source=source,
                        year=year,
                        attempt=r['attempt'],
                        section=r['section'],
                        tags=r['tags'],
                        is_important=r['is_important'],
                        icai_topic=topic_obj,
                        chapter=chapter_obj,
                        created_by=user
                    )

                    if is_mcq:
                        opts = [('A', r['opt_a']), ('B', r['opt_b']), ('C', r['opt_c']), ('D', r['opt_d'])]
                        for ltr, text in opts:
                            if text:
                                is_corr = (ltr == correct_opt_letter if correct_opt_letter else False)
                                QuestionOption.objects.create(
                                    question=q,
                                    text=text,
                                    is_correct=is_corr,
                                    order=ord(ltr) - ord('A') + 1
                                )
                        mcqs_created += 1
                    else:
                        problems_created += 1

                    ans_content = r['answer_text'] or (f"Correct Option: {correct_opt_letter}" if correct_opt_letter else "")
                    if ans_content:
                        Answer.objects.create(
                            question=q,
                            answer_content=ans_content,
                            matching_status='matched'
                        )

                    created_count += 1

        except Exception as e:
            error_rows.append({
                "row": first_r['row_num'],
                "column": "Database Error",
                "message": f"Failed to save question {q_no_target}: {str(e)}"
            })

    # Summary report
    details = []
    if mcqs_created: details.append(f"{mcqs_created} standalone MCQ(s)")
    if scenarios_created: details.append(f"{scenarios_created} Case Scenario(s)")
    if problems_created: details.append(f"{problems_created} Descriptive Problem(s)")

    msg = f"Import complete: {created_count} question(s) created"
    if details:
        msg += f" ({', '.join(details)})"
    msg += f", {len(skipped_rows)} skipped (duplicates), {len(error_rows)} error(s)."

    return {
        'success': created_count > 0,
        'created_count': created_count,
        'skipped_count': len(skipped_rows),
        'error_count': len(error_rows),
        'skipped_rows': skipped_rows[:15],
        'error_rows': error_rows[:15],
        'message': msg
    }


def import_excel_to_verification_batch(
    file_obj: Any,
    user: Any,
    batch_name: Optional[str] = None,
    defaults: Optional[Dict[str, Any]] = None
) -> Dict[str, Any]:
    """
    Editable Verification Importer:
    Parses questions, options, and tables from an uploaded Excel workbook,
    creates an ImportBatch and QuestionImportJob in 'needs_review' status,
    and returns batch details so the admin can review, edit, test solutions,
    and click 'Verify & Publish All Questions'.
    """
    raw_defaults = dict(defaults or {})
    resolved_defaults: Dict[str, Any] = {
        'qualification': raw_defaults.get('qualification') or '',
        'level': raw_defaults.get('level') or raw_defaults.get('ca_level') or '',
        'paper': raw_defaults.get('paper') or '',
        'chapter': raw_defaults.get('chapter') or '',
        'topic': raw_defaults.get('topic') or '',
        'source': raw_defaults.get('source') or '',
        'year': raw_defaults.get('year') or raw_defaults.get('exam_year') or '',
        'attempt': raw_defaults.get('attempt') or raw_defaults.get('exam_session') or '',
        'override_classification': raw_defaults.get('override_classification') or False,
    }
    target_model_type = str(raw_defaults.get('target_question_type') or 'ALL').strip().upper()

    try:
        if raw_defaults.get('topic_id'):
            t_obj = ICAITopic.objects.select_related('chapter__paper__level').filter(id=raw_defaults['topic_id']).first()
            if t_obj:
                resolved_defaults['topic'] = resolved_defaults['topic'] or t_obj.name
                resolved_defaults['chapter'] = resolved_defaults['chapter'] or t_obj.chapter.name
                resolved_defaults['paper'] = resolved_defaults['paper'] or t_obj.chapter.paper.name
                resolved_defaults['level'] = resolved_defaults['level'] or t_obj.chapter.paper.level.name
                resolved_defaults['qualification'] = resolved_defaults['qualification'] or t_obj.chapter.paper.level.qualification
        if raw_defaults.get('chapter_id'):
            c_obj = ICAIChapter.objects.select_related('paper__level').filter(id=raw_defaults['chapter_id']).first()
            if c_obj:
                resolved_defaults['chapter'] = resolved_defaults['chapter'] or c_obj.name
                resolved_defaults['paper'] = resolved_defaults['paper'] or c_obj.paper.name
                resolved_defaults['level'] = resolved_defaults['level'] or c_obj.paper.level.name
                resolved_defaults['qualification'] = resolved_defaults['qualification'] or c_obj.paper.level.qualification
        if raw_defaults.get('paper_id'):
            p_obj = ICAIPaper.objects.select_related('level').filter(id=raw_defaults['paper_id']).first()
            if p_obj:
                resolved_defaults['paper'] = resolved_defaults['paper'] or p_obj.name
                resolved_defaults['level'] = resolved_defaults['level'] or p_obj.level.name
                resolved_defaults['qualification'] = resolved_defaults['qualification'] or p_obj.level.qualification
        if raw_defaults.get('level_id'):
            l_obj = CALevel.objects.filter(id=raw_defaults['level_id']).first()
            if l_obj:
                resolved_defaults['level'] = resolved_defaults['level'] or l_obj.name
                resolved_defaults['qualification'] = resolved_defaults['qualification'] or l_obj.qualification
    except Exception:
        pass

    file_filename = getattr(file_obj, 'name', 'Uploaded_Questions.xlsx')
    data_rows, error_rows, fatal_error = parse_excel_file_to_rows(file_obj, defaults=resolved_defaults)
    if fatal_error:
        return {'success': False, 'error': fatal_error}

    if error_rows:
        return {
            'success': False,
            'error_count': len(error_rows),
            'error_rows': error_rows[:15],
            'message': f"Validation failed on {len(error_rows)} row(s). Please correct the table syntax or required columns and re-upload."
        }

    if not data_rows:
        return {
            'success': False,
            'error_count': 0,
            'error_rows': [],
            'message': "The uploaded Excel file contains no valid question rows."
        }

    grouped_units: List[List[Dict[str, Any]]] = []
    current_named_groups: Dict[str, List[Dict[str, Any]]] = {}

    for row in data_rows:
        gid = row['group_id']
        if not gid:
            grouped_units.append([row])
        else:
            if gid not in current_named_groups:
                current_named_groups[gid] = []
                grouped_units.append(current_named_groups[gid])
            current_named_groups[gid].append(row)

    # Filter grouped units if user selected a specific Target Model Type in UI
    if target_model_type in ('MCQ', 'CASE_SCENARIO', 'DESCRIPTIVE'):
        filtered_units = []
        for g in grouped_units:
            has_ctx = any(bool(r['context']) for r in g)
            is_sc = bool(g[0]['group_id']) and has_ctx
            if target_model_type == 'CASE_SCENARIO' and is_sc:
                filtered_units.append(g)
            elif target_model_type == 'MCQ' and not is_sc and len(g) == 1 and g[0]['question_type'] == 'MCQ':
                filtered_units.append(g)
            elif target_model_type == 'DESCRIPTIVE' and not is_sc and (len(g) > 1 or g[0]['question_type'] != 'MCQ'):
                filtered_units.append(g)
        grouped_units = filtered_units
        if not grouped_units:
            return {
                'success': False,
                'error_count': 0,
                'error_rows': [],
                'message': f"No questions matched the selected Model Type ({target_model_type}) in '{file_filename}'."
            }

    part1_questions = [] # Objective & Case Scenarios
    part2_questions = [] # Descriptive Problems

    total_tables_count = 0
    total_mcqs = 0
    scenarios_count = 0
    problems_count = 0

    first_lvl = None
    first_ppr = None
    first_ch = None
    first_top = None

    for group in grouped_units:
        if not group:
            continue

        first_r = group[0]
        lvl_obj, ppr_obj, ch_obj, top_obj = resolve_or_create_hierarchy(
            qualification=first_r['qualification'],
            level_name=first_r['level'],
            paper_name=first_r['paper'],
            chapter_name=first_r['chapter'],
            topic_name=first_r['topic']
        )
        if not first_lvl:
            first_lvl = lvl_obj
            first_ppr = ppr_obj
            first_ch = ch_obj
            first_top = top_obj

        gid = first_r['group_id']
        has_scenario_context = any(bool(r['context']) for r in group)

        if has_scenario_context and gid:
            # Case Scenario
            scenarios_count += 1
            ctx_candidates = [r for r in group if r['context'] or r['context_tables']]
            best_ctx_row = max(
                ctx_candidates,
                key=lambda r: (len(r.get('context_tables') or []), len(r.get('context') or '')),
                default=None,
            )
            passage = (best_ctx_row['context'] if best_ctx_row and best_ctx_row['context'] else None) or f"Case Scenario {gid}"
            passage_tables = best_ctx_row['context_tables'] if best_ctx_row else []
            packed_passage_tables = pack_tables(passage_tables)
            total_tables_count += len(passage_tables)

            subqs = []
            for s_idx, r in enumerate(group, start=1):
                s_tbl = pack_tables(r['question_tables'])
                ans_tbl = pack_tables(r['answer_tables'])
                if r['question_tables']: total_tables_count += len(r['question_tables'])
                if r['answer_tables']: total_tables_count += len(r['answer_tables'])

                sub_lvl, sub_ppr, sub_ch, sub_top = resolve_or_create_hierarchy(
                    qualification=r['qualification'],
                    level_name=r['level'],
                    paper_name=r['paper'],
                    chapter_name=r['chapter'],
                    topic_name=r['topic']
                )

                opts = []
                if r['question_type'] == 'MCQ':
                    total_mcqs += 1
                    for o_i, (k, key_letter) in enumerate([('opt_a', 'A'), ('opt_b', 'B'), ('opt_c', 'C'), ('opt_d', 'D')]):
                        if r[k]:
                            opts.append({
                                'text': r[k],
                                'option_text': r[k],
                                'is_correct': (key_letter == r['correct_opt']),
                                'order': o_i
                            })
                subqs.append({
                    'identifier': r['q_no'] or f"({s_idx})",
                    'sub_question_number': r['q_no'] or str(s_idx),
                    'original_question_number': f"{gid}.{r['q_no']}",
                    'question_text': r['question_text'],
                    'question_type': r['question_type'],
                    'marks': r['marks'],
                    'is_approved': False,
                    'matching_status': 'matched',
                    'suggested_chapter_id': sub_ch.id,
                    'suggested_chapter_name': sub_ch.name,
                    'suggested_topic_id': sub_top.id,
                    'suggested_topic_name': sub_top.name,
                    'table_data': s_tbl,
                    'structured_table': s_tbl,
                    'options': opts,
                    'official_answer': {
                        'answer_text': r['answer_text'],
                        'solution_text': r['answer_text'],
                        'working_notes': '',
                        'table_data': ans_tbl,
                        'structured_table': ans_tbl,
                        'answer_table_data': ans_tbl
                    },
                    'matched_answer': {
                        'answer_text': r['answer_text'],
                        'solution_text': r['answer_text'],
                        'working_notes': '',
                        'structured_table': ans_tbl,
                        'answer_table_data': ans_tbl
                    }
                })

            q_obj = {
                'question_id': f"q_cs_{uuid.uuid4().hex[:8]}",
                'question_number': gid,
                'question_text': passage,
                'case_scenario_passage': passage,
                'question_type': 'CASE_SCENARIO',
                'marks': sum(sq['marks'] for sq in subqs) or 2,
                'difficulty': group[0]['difficulty'],
                'status': group[0]['status'],
                'source': next((r['source'] for r in group if r.get('has_explicit_source') and r.get('source')), first_r['source']),
                'year': first_r['year'],
                'attempt': first_r['attempt'],
                'section': first_r['section'] or 'Part I',
                'is_important': any(r['is_important'] for r in group),
                'is_approved': False,
                'matching_status': 'matched',
                'tags': group[0]['tags'],
                'suggested_level_id': lvl_obj.id,
                'suggested_level_name': lvl_obj.name,
                'suggested_paper_id': ppr_obj.id,
                'suggested_paper_name': ppr_obj.name,
                'suggested_chapter_id': ch_obj.id,
                'suggested_chapter_name': ch_obj.name,
                'suggested_topic_id': top_obj.id,
                'suggested_topic_name': top_obj.name,
                'table_data': packed_passage_tables,
                'structured_table': packed_passage_tables,
                'scenario_table_data': packed_passage_tables,
                'options': [],
                'subquestions': subqs,
                'sub_questions': subqs,
                'official_answer': {
                    'answer_text': f"Case scenario {gid} containing {len(subqs)} sub-questions.",
                    'solution_text': f"Case scenario {gid} containing {len(subqs)} sub-questions."
                },
                'matched_answer': {
                    'answer_text': f"Case scenario {gid} containing {len(subqs)} sub-questions.",
                    'solution_text': f"Case scenario {gid} containing {len(subqs)} sub-questions."
                }
            }
            part1_questions.append(q_obj)

        elif gid and len(group) > 1 and not has_scenario_context:
            # Multi-part Descriptive Problem
            problems_count += 1
            subqs = []
            for s_idx, r in enumerate(group, start=1):
                s_tbl = pack_tables(r['question_tables'])
                ans_tbl = pack_tables(r['answer_tables'])
                if r['question_tables']: total_tables_count += len(r['question_tables'])
                if r['answer_tables']: total_tables_count += len(r['answer_tables'])

                sub_lvl, sub_ppr, sub_ch, sub_top = resolve_or_create_hierarchy(
                    qualification=r['qualification'],
                    level_name=r['level'],
                    paper_name=r['paper'],
                    chapter_name=r['chapter'],
                    topic_name=r['topic']
                )

                subqs.append({
                    'identifier': r['q_no'] or f"({chr(96 + s_idx)})",
                    'sub_question_number': r['q_no'] or f"({chr(96 + s_idx)})",
                    'original_question_number': r['q_no'],
                    'question_text': r['question_text'],
                    'question_type': 'NORMAL',
                    'marks': r['marks'],
                    'is_approved': False,
                    'matching_status': 'matched',
                    'suggested_level_id': sub_lvl.id,
                    'suggested_level_name': sub_lvl.name,
                    'suggested_paper_id': sub_ppr.id,
                    'suggested_paper_name': sub_ppr.name,
                    'suggested_chapter_id': sub_ch.id,
                    'suggested_chapter_name': sub_ch.name,
                    'suggested_topic_id': sub_top.id,
                    'suggested_topic_name': sub_top.name,
                    'table_data': s_tbl,
                    'structured_table': s_tbl,
                    'options': [],
                    'official_answer': {
                        'answer_text': r['answer_text'],
                        'solution_text': r['answer_text'],
                        'working_notes': '',
                        'table_data': ans_tbl,
                        'structured_table': ans_tbl,
                        'answer_table_data': ans_tbl
                    },
                    'matched_answer': {
                        'answer_text': r['answer_text'],
                        'solution_text': r['answer_text'],
                        'working_notes': '',
                        'structured_table': ans_tbl,
                        'answer_table_data': ans_tbl
                    }
                })

            parent_q_text = f"Question {gid}: Comprehensive descriptive problem with {len(subqs)} sub-parts."
            parent_ans_text = "\n\n".join(f"【 Solution {sq['identifier']} 】\n{sq['official_answer']['answer_text']}" for sq in subqs)
            q_obj = {
                'question_id': f"q_prob_{uuid.uuid4().hex[:8]}",
                'question_number': gid,
                'question_text': parent_q_text,
                'case_scenario_passage': '',
                'question_type': 'NORMAL',
                'marks': sum(sq['marks'] for sq in subqs) or 10,
                'difficulty': group[0]['difficulty'],
                'status': group[0]['status'],
                'source': next((r['source'] for r in group if r.get('has_explicit_source') and r.get('source')), first_r['source']),
                'year': first_r['year'],
                'attempt': first_r['attempt'],
                'section': first_r['section'] or 'Part II',
                'is_important': any(r['is_important'] for r in group),
                'is_approved': False,
                'matching_status': 'matched',
                'tags': group[0]['tags'],
                'suggested_level_id': lvl_obj.id,
                'suggested_level_name': lvl_obj.name,
                'suggested_paper_id': ppr_obj.id,
                'suggested_paper_name': ppr_obj.name,
                'suggested_chapter_id': ch_obj.id,
                'suggested_chapter_name': ch_obj.name,
                'suggested_topic_id': top_obj.id,
                'suggested_topic_name': top_obj.name,
                'table_data': None,
                'structured_table': None,
                'options': [],
                'subquestions': subqs,
                'sub_questions': subqs,
                'official_answer': {
                    'answer_text': parent_ans_text,
                    'solution_text': parent_ans_text
                },
                'matched_answer': {
                    'answer_text': parent_ans_text,
                    'solution_text': parent_ans_text
                }
            }
            part2_questions.append(q_obj)

        else:
            # Standalone question
            r = group[0]
            s_tbl = pack_tables(r['question_tables'])
            ans_tbl = pack_tables(r['answer_tables'])
            ctx_tbl = pack_tables(r['context_tables'])
            if r['question_tables']: total_tables_count += len(r['question_tables'])
            if r['answer_tables']: total_tables_count += len(r['answer_tables'])
            if r['context_tables']: total_tables_count += len(r['context_tables'])

            opts = []
            if r['question_type'] == 'MCQ':
                total_mcqs += 1
                for o_i, (k, key_letter) in enumerate([('opt_a', 'A'), ('opt_b', 'B'), ('opt_c', 'C'), ('opt_d', 'D')]):
                    if r[k]:
                        opts.append({
                            'text': r[k],
                            'option_text': r[k],
                            'is_correct': (key_letter == r['correct_opt']),
                            'order': o_i
                        })

            q_obj = {
                'question_id': f"q_std_{uuid.uuid4().hex[:8]}",
                'question_number': r['q_no'],
                'question_text': r['question_text'],
                'case_scenario_passage': r['context'] or '',
                'scenario_table_data': ctx_tbl,
                'question_type': 'MCQ' if r['question_type'] == 'MCQ' else 'NORMAL',
                'marks': r['marks'],
                'difficulty': r['difficulty'],
                'status': r['status'],
                'source': r['source'],
                'year': r['year'],
                'attempt': r['attempt'],
                'section': r['section'] or ('Part I' if r['question_type'] == 'MCQ' else 'Part II'),
                'is_important': r['is_important'],
                'is_approved': False,
                'matching_status': 'matched',
                'tags': r['tags'],
                'suggested_level_id': lvl_obj.id,
                'suggested_level_name': lvl_obj.name,
                'suggested_paper_id': ppr_obj.id,
                'suggested_paper_name': ppr_obj.name,
                'suggested_chapter_id': ch_obj.id,
                'suggested_chapter_name': ch_obj.name,
                'suggested_topic_id': top_obj.id,
                'suggested_topic_name': top_obj.name,
                'table_data': s_tbl,
                'structured_table': s_tbl,
                'options': opts,
                'subquestions': [],
                'sub_questions': [],
                'official_answer': {
                    'answer_text': r['answer_text'],
                    'solution_text': r['answer_text'],
                    'working_notes': '',
                    'table_data': ans_tbl,
                    'structured_table': ans_tbl,
                    'answer_table_data': ans_tbl
                },
                'matched_answer': {
                    'answer_text': r['answer_text'],
                    'solution_text': r['answer_text'],
                    'working_notes': '',
                    'structured_table': ans_tbl,
                    'answer_table_data': ans_tbl
                }
            }
            if r['question_type'] == 'MCQ':
                part1_questions.append(q_obj)
            else:
                problems_count += 1
                part2_questions.append(q_obj)

    sections = []
    if part1_questions:
        sections.append({
            'section_name': 'Part I (Objective Questions & Case Scenarios)',
            'title': 'Part I (Objective Questions & Case Scenarios)',
            'questions': part1_questions
        })
    if part2_questions:
        sections.append({
            'section_name': 'Part II (Descriptive & Practical Problems)',
            'title': 'Part II (Descriptive & Practical Problems)',
            'questions': part2_questions
        })

    total_detected = len(part1_questions) + len(part2_questions)
    first_r = grouped_units[0][0] if (grouped_units and grouped_units[0]) else data_rows[0]
    batch_source = (
        resolved_defaults.get('source')
        if str(resolved_defaults.get('override_classification') or '').lower() in ('true', '1', 'yes') and resolved_defaults.get('source')
        else next((r['source'] for g in grouped_units for r in g if r.get('has_explicit_source') and r.get('source')), first_r['source'])
    )
    override_cls_flag = str(resolved_defaults.get('override_classification') or '').lower() in ('true', '1', 'yes')
    user_inst = getattr(user, 'institution', None) if user else None
    is_platform_wide = (user_inst is None or getattr(user, 'is_superuser', False))

    batch = ImportBatch.objects.create(
        name=batch_name or f"Excel Import - {file_filename} - {timezone.now().strftime('%d %b %Y, %H:%M')}",
        created_by=user if getattr(user, 'is_authenticated', False) else None,
        institution=user_inst,
        is_platform_wide=is_platform_wide,
        ca_level=first_lvl.name if first_lvl else 'CA Intermediate',
        level=first_lvl,
        paper=first_ppr,
        chapter=first_ch,
        topic=first_top,
        exam_session=first_r['attempt'],
        exam_year=int(first_r['year']) if str(first_r['year']).isdigit() else 2026,
        source=batch_source,
        status='needs_review',
        stage_label='Excel questions loaded - Ready for review & publishing',
        progress_percent=100,
        total_documents=1,
        total_questions_detected=total_detected,
        matched_answers_count=total_detected,
        tables_count=total_tables_count,
        mcqs_count=total_mcqs,
        batch_payload={
            'sections': sections,
            'target_question_type': target_model_type or 'ALL',
            'source_format': 'EXCEL',
            'override_classification': override_cls_flag,
        }
    )

    job = QuestionImportJob.objects.create(
        batch=batch,
        created_by=user if getattr(user, 'is_authenticated', False) else None,
        institution=user_inst,
        is_platform_wide=is_platform_wide,
        status='needs_review',
        stage_label='Ready for Review',
        progress_percent=100,
        ca_level=first_lvl.name if first_lvl else 'CA Intermediate',
        level=first_lvl,
        paper=first_ppr,
        chapter=first_ch,
        topic=first_top,
        exam_session=first_r['attempt'],
        exam_year=int(first_r['year']) if str(first_r['year']).isdigit() else 2026,
        source=batch_source,
        question_pdf_filename=file_filename,
        extracted_payload={
            'sections': sections,
            'target_question_type': target_model_type or 'ALL',
            'source_format': 'EXCEL',
            'override_classification': override_cls_flag,
        }
    )

    try:
        from django.core.files.base import ContentFile
        if hasattr(file_obj, 'seek'):
            file_obj.seek(0)
            f_content = file_obj.read()
            c_file = ContentFile(f_content, name=file_filename)
        else:
            c_file = file_obj
        with transaction.atomic():
            SourceDocument.objects.create(
                batch=batch,
                job=job,
                institution=user_inst,
                file=c_file,
                filename=file_filename,
                file_type='COMBINED',
                status='extracted'
            )
    except Exception:
        pass

    try:
        with transaction.atomic():
            ImportAuditLog.objects.create(
                batch=batch,
                job=job,
                user=user if getattr(user, 'is_authenticated', False) else None,
                action="UPLOAD_DOCUMENTS",
                question_reference=f"Excel File: {file_filename}",
                details={
                    "total_questions": total_detected,
                    "mcq_count": total_mcqs,
                    "scenario_count": scenarios_count,
                    "problem_count": problems_count,
                    "tables_count": total_tables_count,
                    "format": "Excel .xlsx"
                }
            )
    except Exception:
        pass

    return {
        'success': True,
        'batch_id': str(batch.id),
        'job_id': str(job.id),
        'total_questions': total_detected,
        'mcq_count': total_mcqs,
        'scenario_count': scenarios_count,
        'problem_count': problems_count,
        'tables_count': total_tables_count,
        'message': f"Successfully created verification batch '{batch.name}' with {total_detected} questions and {total_tables_count} tables. Ready for verification and publishing."
    }


# ─────────────────────────────────────────────────────────────────────────────
# 6. LOSSLESS ROUND-TRIP EXPORT (SPEC PAGE 6)
# ─────────────────────────────────────────────────────────────────────────────

def export_questions_to_excel(queryset=None) -> Tuple[io.BytesIO, str]:
    """
    Exports questions to Excel emitting the exact round-trip columns so
    export -> edit -> re-import is 100% lossless.
    Reconstructs inline [TABLE]...[/TABLE] blocks from table_data and answer_table_data.
    Emits scenario sub-questions and multi-parts with Group ID and Case Scenario Context.
    """
    if queryset is None:
        queryset = SubjectiveQuestion.objects.select_related(
            'icai_topic', 'icai_topic__chapter', 'icai_topic__chapter__paper',
            'icai_topic__chapter__paper__level', 'scenario', 'parent_question'
        ).prefetch_related('options', 'parts', 'answer_records', 'child_questions').order_by('id')

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Questions"
    ws.views.sheetView[0].showGridLines = True

    header_font = Font(name='Segoe UI', size=11, bold=True, color='FFFFFF')
    header_fill = PatternFill(start_color='1E3A5F', end_color='1E3A5F', fill_type='solid')
    header_align = Alignment(horizontal='center', vertical='center', wrap_text=True)
    border_thin = Border(
        left=Side(style='thin', color='CBD5E1'),
        right=Side(style='thin', color='CBD5E1'),
        top=Side(style='thin', color='CBD5E1'),
        bottom=Side(style='thin', color='CBD5E1')
    )

    col_widths = [
        12, 14, 18, 22, 22, 20, 12, 8, 10, 10, 10, 16,
        8, 12, 10, 50, 55, 24, 24, 24, 24, 14, 50, 16, 12
    ]

    ws.row_dimensions[1].height = 32
    for col_idx, (hdr, width) in enumerate(zip(SPEC_HEADERS, col_widths), start=1):
        cell = ws.cell(row=1, column=col_idx, value=hdr)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = header_align
        cell.border = border_thin
        col_letter = get_column_letter(col_idx)
        ws.column_dimensions[col_letter].width = max(width, 12)
    ws.freeze_panes = 'A2'

    regular_font = Font(name='Segoe UI', size=10)
    left_align   = Alignment(horizontal='left', vertical='top', wrap_text=True)
    center_align = Alignment(horizontal='center', vertical='top', wrap_text=True)

    current_row = 2

    def format_row(q_obj, group_id="", context_str="", is_child=False):
        nonlocal current_row

        # Hierarchy
        qual = "CA"
        lvl = ""
        ppr = ""
        ch = ""
        top = ""
        if q_obj.icai_topic:
            top = q_obj.icai_topic.name
            if q_obj.icai_topic.chapter:
                ch = q_obj.icai_topic.chapter.name
                if q_obj.icai_topic.chapter.paper:
                    ppr = q_obj.icai_topic.chapter.paper.name
                    if q_obj.icai_topic.chapter.paper.level:
                        lvl = q_obj.icai_topic.chapter.paper.level.name
                        qual = q_obj.icai_topic.chapter.paper.level.qualification

        # Question Type
        q_type_str = "MCQ" if q_obj.question_type == 'MCQ' else "DESCRIPTIVE"
        if q_obj.question_type == 'CASE_SCENARIO' and not is_child:
            q_type_str = "CASE_SCENARIO"

        # Reconstruct Question Text with inline tables
        q_text_full = reconstruct_text_with_tables(q_obj.question_text, q_obj.table_data)

        # Reconstruct Answer Text with inline tables
        ans_obj = q_obj.answer_records.first()
        raw_ans = ans_obj.answer_content if ans_obj else (q_obj.correct_answer or "")
        ans_full = reconstruct_text_with_tables(raw_ans, q_obj.answer_table_data)

        # Options A, B, C, D
        opt_a, opt_b, opt_c, opt_d = "", "", "", ""
        correct_opt = ""
        options = list(q_obj.options.all().order_by('order'))
        for idx, o in enumerate(options):
            if idx == 0: opt_a = o.text
            elif idx == 1: opt_b = o.text
            elif idx == 2: opt_c = o.text
            elif idx == 3: opt_d = o.text
            if o.is_correct:
                correct_opt = chr(65 + idx)

        row_vals = [
            group_id,
            qual,
            lvl,
            ppr,
            ch,
            top,
            q_obj.source,
            q_obj.year,
            q_obj.attempt,
            q_obj.section or "",
            q_obj.q_no,
            q_type_str,
            q_obj.marks,
            q_obj.difficulty,
            q_obj.status,
            context_str,
            q_text_full,
            opt_a,
            opt_b,
            opt_c,
            opt_d,
            correct_opt,
            ans_full,
            q_obj.tags or "",
            "Yes" if q_obj.is_important else "No"
        ]

        ws.row_dimensions[current_row].height = 24
        for c_idx, val in enumerate(row_vals, start=1):
            cell = ws.cell(row=current_row, column=c_idx, value=val)
            cell.font = regular_font
            cell.border = border_thin
            if c_idx in (16, 17, 18, 19, 20, 21, 23, 24):
                cell.alignment = left_align
            else:
                cell.alignment = center_align

        current_row += 1

    # Iterate through root questions
    root_questions = queryset.filter(parent_question__isnull=True)
    for q in root_questions:
        if q.question_type == 'CASE_SCENARIO':
            # Export children with Group ID and Case Scenario Context
            gid = q.q_no
            ctx = reconstruct_text_with_tables(q.case_scenario_passage or q.question_text, q.table_data)
            children = q.child_questions.all().order_by('id')
            if children.exists():
                for ch_q in children:
                    format_row(ch_q, group_id=gid, context_str=ctx, is_child=True)
            else:
                # Scenario without child questions: export parent
                format_row(q, group_id=gid, context_str=ctx)

        elif q.parts.exists() or q.child_questions.exists():
            # Multi-part question
            gid = q.q_no
            children = q.child_questions.all().order_by('id')
            if children.exists():
                for ch_q in children:
                    format_row(ch_q, group_id=gid, is_child=True)
            else:
                format_row(q, group_id=gid)
        else:
            # Standalone question
            format_row(q, group_id="")

    buffer = io.BytesIO()
    wb.save(buffer)
    buffer.seek(0)
    return buffer, "QBank_Exported_Questions.xlsx"
