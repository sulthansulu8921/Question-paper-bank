import api from '@/api/axios';

export interface ParsedAccountingTable {
    type: string;
    headers: string[];
    rows: string[][];
}

export interface ParsedExcelQuestionRow {
    rowNum: number;
    groupId: string;
    qualification: string;
    level: string;
    hasExplicitLevel: boolean;
    paper: string;
    hasExplicitPaper: boolean;
    chapter: string;
    hasExplicitChapter: boolean;
    topic: string;
    hasExplicitTopic: boolean;
    source: string;
    hasExplicitSource: boolean;
    year: string;
    hasExplicitYear: boolean;
    attempt: string;
    hasExplicitAttempt: boolean;
    section: string;
    qNo: string;
    questionType: string;
    marks: number;
    difficulty: string;
    status: string;
    contextClean: string;
    contextTables: ParsedAccountingTable[];
    questionClean: string;
    questionTables: ParsedAccountingTable[];
    answerClean: string;
    answerTables: ParsedAccountingTable[];
    tags: string;
    isImportant: boolean;
}

const ATTEMPT_MAP: Record<string, string> = {
    JAN: 'JAN', JANUARY: 'JAN', 'JAN.': 'JAN',
    MAY: 'MAY',
    SEP: 'SEP', SEPT: 'SEP', SEPTEMBER: 'SEP', 'SEP.': 'SEP',
    NOV: 'NOV', NOVEMBER: 'NOV', 'NOV.': 'NOV',
};

function normalizeAttempt(raw: string): string {
    const s = (raw || '').trim().toUpperCase();
    if (!s) return 'JAN';
    return ATTEMPT_MAP[s] || s.slice(0, 3);
}

function normalizeColumnName(h: string): string {
    return (h || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '');
}

const COLUMN_ALIASES: Record<string, string[]> = {
    group_id: ['group_id', 'group', 'scenario_id', 'case_scenario_id', 'case_id', 'group_no'],
    qualification: ['qualification', 'stream', 'course_category', 'board', 'exam_board', 'program_type', 'qual'],
    level: ['level', 'course', 'course_level', 'exam_level', 'level_name', 'course_name', 'class', 'grade', 'program', 'stage'],
    paper: ['paper', 'exam_paper', 'subject', 'subject_name', 'paper_name', 'sub', 'course_subject'],
    chapter: ['chapter', 'exam_chapter', 'unit', 'module', 'chapter_name', 'topic_chapter', 'lesson', 'ch'],
    topic: ['topic', 'exam_topic', 'sub_topic', 'topic_name', 'concept', 'subtopic', 'section_name'],
    source: ['source', 'exam_source', 'origin', 'exam_type', 'material_type', 'source_type', 'question_source', 'paper_source'],
    year: ['year', 'exam_year', 'session_year', 'yr'],
    attempt: ['attempt', 'exam_attempt', 'month', 'session', 'exam_session', 'att'],
    section: ['section', 'part', 'group_section', 'sec'],
    q_no: ['q_no', 'question_no', 'qno', 'sub_q_no', 'q_num', 'question_number', 'q', 'id', 'sl_no', 's_no', 'sno', 'no', 'number', 'item_no'],
    question_type: ['question_type', 'type', 'q_type', 'format', 'question_format', 'item_type'],
    marks: ['marks', 'mark', 'weightage', 'score', 'points', 'max_marks'],
    difficulty: ['difficulty', 'level_difficulty', 'difficulty_level', 'diff'],
    status: ['status', 'review_status'],
    case_scenario_context: ['case_scenario_context', 'case_passage', 'scenario_passage', 'passage', 'context', 'scenario_text', 'case_study', 'case_study_text', 'scenario', 'case_context', 'case'],
    question_text: ['question_text', 'question', 'stem', 'problem', 'prompt', 'problem_text', 'question_statement', 'q_text', 'particulars', 'content', 'description'],
    option_a: ['option_a', 'opt_a', 'a', 'choice_a', 'option1', 'opt1', 'option_1'],
    option_b: ['option_b', 'opt_b', 'b', 'choice_b', 'option2', 'opt2', 'option_2'],
    option_c: ['option_c', 'opt_c', 'c', 'choice_c', 'option3', 'opt3', 'option_3'],
    option_d: ['option_d', 'opt_d', 'd', 'choice_d', 'option4', 'opt4', 'option_4'],
    correct_option: ['correct_option', 'correct_opt', 'ans_opt', 'mcq_ans', 'correct', 'right_option', 'answer_option', 'correct_choice'],
    answer_solution: ['answer_solution', 'answer', 'solution', 'suggested_answer', 'solution_text', 'answer_text', 'ans', 'explanation', 'working_notes', 'key'],
    tags: ['tags', 'tag', 'keywords', 'label'],
    is_important: ['is_important', 'important', 'imp', 'starred', 'priority'],
};

export function splitTextAndTablesClient(rawText: string): { cleanText: string; tables: ParsedAccountingTable[] } {
    const raw = (rawText || '').trim();
    if (!raw || !/\[\/TABLE\]/i.test(raw)) {
        return { cleanText: raw, tables: [] };
    }
    const tables: ParsedAccountingTable[] = [];
    const cleanText = raw.replace(/\[TABLE\]([\s\S]*?)\[\/TABLE\]/gi, (_match, block) => {
        const lines = String(block || '')
            .split(/\r?\n/)
            .map((ln) => ln.trim())
            .filter(Boolean);
        if (lines.length === 0) return '';
        const grid = lines.map((ln) => ln.split('|').map((c) => c.trim()));
        const headers = grid[0] || [];
        if (headers.length === 0) return '';
        const rows = grid.slice(1).map((r) => {
            if (r.length === headers.length) return r;
            if (r.length < headers.length) {
                return [...r, ...Array(headers.length - r.length).fill('')];
            }
            return [...r.slice(0, headers.length - 1), r.slice(headers.length - 1).join(' | ')];
        });
        tables.push({
            type: 'cursor',
            headers,
            rows,
        });
        return `[TABLE-${tables.length}]`;
    });
    return { cleanText: cleanText.trim(), tables };
}

function parseCsvMatrix(text: string): string[][] {
    const clean = text.replace(/^\uFEFF/, '');
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];
        if (inQuotes) {
            if (ch === '"') {
                if (i + 1 < clean.length && clean[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                field += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            row.push(field);
            field = '';
        } else if (ch === '\r') {
            if (i + 1 < clean.length && clean[i + 1] === '\n') i++;
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else if (ch === '\n') {
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else {
            field += ch;
        }
    }
    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

async function decompressRawDeflate(data: Uint8Array): Promise<Uint8Array> {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('Browser DecompressionStream API not available');
    }
    const ds = new DecompressionStream('deflate-raw');
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const stream = new Blob([copy.buffer]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
}

async function readZipEntries(buffer: ArrayBuffer): Promise<Record<string, Uint8Array>> {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const decoder = new TextDecoder('utf-8');

    // Locate End of Central Directory (0x06054b50)
    let eocdOffset = -1;
    const minSearch = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minSearch; i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset < 0) {
        throw new Error('Invalid XLSX archive (missing EOCD)');
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);

    const out: Record<string, Uint8Array> = {};
    let ptr = cdOffset;

    for (let idx = 0; idx < totalEntries && ptr + 46 <= bytes.length; idx++) {
        if (view.getUint32(ptr, true) !== 0x02014b50) break;
        const method = view.getUint16(ptr + 10, true);
        const compressedSize = view.getUint32(ptr + 20, true);
        const nameLen = view.getUint16(ptr + 28, true);
        const extraLen = view.getUint16(ptr + 30, true);
        const commentLen = view.getUint16(ptr + 32, true);
        const localHeaderOffset = view.getUint32(ptr + 42, true);

        const filename = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
        ptr += 46 + nameLen + extraLen + commentLen;

        if (!filename || filename.endsWith('/')) continue;
        if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;

        const lNameLen = view.getUint16(localHeaderOffset + 26, true);
        const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
        const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
        const compressedData = bytes.subarray(dataStart, dataStart + compressedSize);

        if (method === 0) {
            out[filename] = compressedData;
        } else if (method === 8) {
            out[filename] = await decompressRawDeflate(compressedData);
        }
    }
    return out;
}

function decodeXmlEntities(str: string): string {
    return str
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(parseInt(n, 10)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function colLettersToIndex(cellRef: string): number {
    const match = cellRef.match(/^[A-Za-z]+/);
    if (!match) return -1;
    const letters = match[0].toUpperCase();
    let idx = 0;
    for (let i = 0; i < letters.length; i++) {
        idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return idx - 1;
}

function extractXmlTagTexts(xmlSnippet: string): string {
    const parts: string[] = [];
    const tRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
    let m: RegExpExecArray | null;
    while ((m = tRegex.exec(xmlSnippet)) !== null) {
        parts.push(decodeXmlEntities(m[1]));
    }
    return parts.join('');
}

function parseSharedStringsXml(xml: string): string[] {
    const strings: string[] = [];
    const siRegex = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/gi;
    let m: RegExpExecArray | null;
    while ((m = siRegex.exec(xml)) !== null) {
        strings.push(extractXmlTagTexts(m[1]));
    }
    return strings;
}

function parseWorksheetXml(xml: string, sharedStrings: string[]): string[][] {
    const matrix: string[][] = [];
    const rowRegex = /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/gi;
    let rMatch: RegExpExecArray | null;

    while ((rMatch = rowRegex.exec(xml)) !== null) {
        const rowBody = rMatch[1];
        const rowArr: string[] = [];
        let fallbackCol = 0;

        const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
        let cMatch: RegExpExecArray | null;
        while ((cMatch = cellRegex.exec(rowBody)) !== null) {
            const attrs = cMatch[1] || '';
            const inner = cMatch[2] || '';

            const rAttr = attrs.match(/\br="([^"]+)"/i);
            const tAttr = attrs.match(/\bt="([^"]+)"/i);
            const colIdx = rAttr ? colLettersToIndex(rAttr[1]) : fallbackCol;
            const resolvedCol = colIdx >= 0 ? colIdx : fallbackCol;
            fallbackCol = resolvedCol + 1;

            const cellType = (tAttr ? tAttr[1] : '').toLowerCase();
            let val = '';

            if (cellType === 'inlinestr') {
                const isMatch = inner.match(/<is(?:\s[^>]*)?>([\s\S]*?)<\/is>/i);
                val = extractXmlTagTexts(isMatch ? isMatch[1] : inner);
            } else if (cellType === 's') {
                const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i);
                const sIdx = vMatch ? parseInt(vMatch[1].trim(), 10) : -1;
                val = sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : '';
            } else if (cellType === 'b') {
                const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i);
                val = vMatch && vMatch[1].trim() === '1' ? 'TRUE' : 'FALSE';
            } else {
                const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i);
                if (vMatch) {
                    val = decodeXmlEntities(vMatch[1]);
                } else if (/<t\b/i.test(inner)) {
                    val = extractXmlTagTexts(inner);
                }
            }

            while (rowArr.length <= resolvedCol) rowArr.push('');
            rowArr[resolvedCol] = val;
        }
        if (rowArr.some((c) => (c || '').trim().length > 0)) {
            matrix.push(rowArr);
        }
    }
    return matrix;
}

function selectXlsxSheetMatrices(entries: Record<string, Uint8Array>): string[][][] {
    const decoder = new TextDecoder('utf-8');
    const ssBytes = entries['xl/sharedStrings.xml'];
    const sharedStrings = ssBytes ? parseSharedStringsXml(decoder.decode(ssBytes)) : [];

    const wbBytes = entries['xl/workbook.xml'];
    const relsBytes = entries['xl/_rels/workbook.xml.rels'];
    const targetPaths: { name: string; path: string }[] = [];

    if (wbBytes && relsBytes) {
        const wbXml = decoder.decode(wbBytes);
        const relsXml = decoder.decode(relsBytes);
        const relMap: Record<string, string> = {};
        const relRegex = /<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/gi;
        const relRegexRev = /<Relationship\b[^>]*\bTarget="([^"]+)"[^>]*\bId="([^"]+)"/gi;
        let rm: RegExpExecArray | null;
        while ((rm = relRegex.exec(relsXml)) !== null) {
            relMap[rm[1]] = rm[2];
        }
        while ((rm = relRegexRev.exec(relsXml)) !== null) {
            if (!relMap[rm[2]]) relMap[rm[2]] = rm[1];
        }

        const sheetRegex = /<sheet\b([^>]*?)\/?>/gi;
        let sm: RegExpExecArray | null;
        while ((sm = sheetRegex.exec(wbXml)) !== null) {
            const attrs = sm[1];
            const nameMatch = attrs.match(/\bname="([^"]+)"/i);
            const ridMatch = attrs.match(/\br:id="([^"]+)"/i);
            const name = nameMatch ? decodeXmlEntities(nameMatch[1]) : 'Sheet';
            const rid = ridMatch ? ridMatch[1] : '';
            const relTarget = rid ? relMap[rid] : '';
            if (relTarget) {
                const normPath = relTarget.startsWith('/') ? relTarget.slice(1) : `xl/${relTarget.replace(/^\.\//, '')}`;
                targetPaths.push({ name, path: normPath });
            }
        }
    }

    if (targetPaths.length === 0) {
        Object.keys(entries)
            .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
            .sort()
            .forEach((p, idx) => targetPaths.push({ name: `Sheet${idx + 1}`, path: p }));
    }

    const qSheet = targetPaths.find((s) => s.name.trim().toLowerCase() === 'questions');
    const selected = qSheet
        ? [qSheet]
        : targetPaths.filter((s) => !/(instruct|guide|help|readme)/i.test(s.name));
    const finalSheets = selected.length > 0 ? selected : targetPaths.slice(0, 1);

    return finalSheets
        .filter((s) => !!entries[s.path])
        .map((s) => parseWorksheetXml(decoder.decode(entries[s.path]), sharedStrings));
}

export async function parseExcelOrCsvRowsClient(file: File): Promise<ParsedExcelQuestionRow[]> {
    const filename = (file.name || '').toLowerCase();
    let sheetMatrices: string[][][] = [];

    if (filename.endsWith('.csv')) {
        const text = await file.text();
        sheetMatrices = [parseCsvMatrix(text)];
    } else {
        try {
            const buf = await file.arrayBuffer();
            const entries = await readZipEntries(buf);
            sheetMatrices = selectXlsxSheetMatrices(entries);
        } catch {
            // Fallback for CSV content without .csv extension
            const text = await file.text();
            if (text.includes(',') && text.includes('\n')) {
                sheetMatrices = [parseCsvMatrix(text)];
            } else {
                return [];
            }
        }
    }

    const parsedRows: ParsedExcelQuestionRow[] = [];

    for (const rawRows of sheetMatrices) {
        if (!rawRows || rawRows.length < 2) continue;

        let headerIdx = -1;
        let resolvedCols: Record<string, number> = {};

        for (let rIdx = 0; rIdx < Math.min(rawRows.length, 15); rIdx++) {
            const row = rawRows[rIdx] || [];
            const colMap: Record<string, number> = {};
            const normHeaders = row.map((v) => normalizeColumnName(v || ''));

            for (const [canon, aliasList] of Object.entries(COLUMN_ALIASES)) {
                let foundIdx = -1;
                for (let cI = 0; cI < normHeaders.length; cI++) {
                    if (normHeaders[cI] && aliasList.includes(normHeaders[cI])) {
                        foundIdx = cI;
                        break;
                    }
                }
                if (foundIdx < 0) {
                    for (let cI = 0; cI < normHeaders.length; cI++) {
                        if (normHeaders[cI] && aliasList.some((al) => normHeaders[cI].includes(al))) {
                            foundIdx = cI;
                            break;
                        }
                    }
                }
                if (foundIdx >= 0) colMap[canon] = foundIdx;
            }

            if (colMap.question_text !== undefined || colMap.q_no !== undefined || colMap.case_scenario_context !== undefined) {
                headerIdx = rIdx;
                resolvedCols = colMap;
                break;
            }
        }

        if (headerIdx < 0) continue;

        const getVal = (row: string[], canon: string): string => {
            const cIdx = resolvedCols[canon];
            if (cIdx === undefined || cIdx >= row.length || row[cIdx] == null) return '';
            const val = String(row[cIdx]).trim();
            return ['none', 'null', 'nan'].includes(val.toLowerCase()) ? '' : val;
        };

        for (let i = headerIdx + 1; i < rawRows.length; i++) {
            const rVals = rawRows[i] || [];
            if (!rVals.some((v) => (v || '').trim().length > 0)) continue;

            const qTextRaw = getVal(rVals, 'question_text');
            const ctxRaw = getVal(rVals, 'case_scenario_context');
            if (!qTextRaw && !ctxRaw) continue;

            const qNo = getVal(rVals, 'q_no') || `Q${i - headerIdx}`;
            const rawType = getVal(rVals, 'question_type').toUpperCase();
            const qType = rawType.includes('MCQ')
                ? 'MCQ'
                : (rawType.includes('SCENARIO') ? 'CASE_SCENARIO' : ((getVal(rVals, 'option_a') || getVal(rVals, 'option_b')) ? 'MCQ' : 'DESCRIPTIVE'));

            const marksRaw = parseFloat(getVal(rVals, 'marks'));
            const marks = Number.isFinite(marksRaw) ? marksRaw : (qType === 'MCQ' ? 1 : 4);

            const { cleanText: contextClean, tables: contextTables } = splitTextAndTablesClient(ctxRaw);
            const { cleanText: questionClean, tables: questionTables } = splitTextAndTablesClient(qTextRaw);
            const { cleanText: answerClean, tables: answerTables } = splitTextAndTablesClient(getVal(rVals, 'answer_solution'));

            const rawLevel = getVal(rVals, 'level');
            const rawPaper = getVal(rVals, 'paper');
            const rawChapter = getVal(rVals, 'chapter');
            const rawTopic = getVal(rVals, 'topic');
            const rawSource = getVal(rVals, 'source');
            const rawYear = getVal(rVals, 'year');
            const rawAttempt = getVal(rVals, 'attempt');

            parsedRows.push({
                rowNum: i + 1,
                groupId: getVal(rVals, 'group_id'),
                qualification: getVal(rVals, 'qualification') || 'CA',
                level: rawLevel || 'CA Intermediate',
                hasExplicitLevel: Boolean(rawLevel),
                paper: rawPaper || 'Advanced Accounting',
                hasExplicitPaper: Boolean(rawPaper),
                chapter: rawChapter || '',
                hasExplicitChapter: Boolean(rawChapter),
                topic: rawTopic || '',
                hasExplicitTopic: Boolean(rawTopic),
                source: rawSource || 'PYQ',
                hasExplicitSource: Boolean(rawSource),
                year: rawYear || '2025',
                hasExplicitYear: Boolean(rawYear),
                attempt: normalizeAttempt(rawAttempt),
                hasExplicitAttempt: Boolean(rawAttempt),
                section: getVal(rVals, 'section'),
                qNo,
                questionType: qType,
                marks,
                difficulty: (getVal(rVals, 'difficulty') || 'MEDIUM').toUpperCase(),
                status: (getVal(rVals, 'status') || 'ACTIVE').toUpperCase(),
                contextClean,
                contextTables,
                questionClean,
                questionTables,
                answerClean,
                answerTables,
                tags: getVal(rVals, 'tags'),
                isImportant: ['yes', 'true', '1'].includes(getVal(rVals, 'is_important').toLowerCase()),
            });
        }
    }

    return parsedRows;
}

function normKey(s: string | undefined | null): string {
    return (s || '').trim().toLowerCase().replace(/\s+/g, '');
}

function findMatchingRow(
    rows: ParsedExcelQuestionRow[],
    qNo: string,
    groupId?: string,
    usedRowNums?: Set<number>
): ParsedExcelQuestionRow | undefined {
    const nQ = normKey(qNo);
    const nG = normKey(groupId);

    if (nG && nQ) {
        const exact = rows.find((r) => normKey(r.groupId) === nG && normKey(r.qNo) === nQ && (!usedRowNums || !usedRowNums.has(r.rowNum)));
        if (exact) return exact;
    }
    if (nQ) {
        const byStandaloneQ = !nG
            ? rows.find((r) => normKey(r.qNo) === nQ && !normKey(r.groupId) && (!usedRowNums || !usedRowNums.has(r.rowNum)))
            : rows.find((r) => normKey(r.qNo) === nQ && normKey(r.groupId) === nG && (!usedRowNums || !usedRowNums.has(r.rowNum)));
        if (byStandaloneQ) return byStandaloneQ;
        const looseQ = rows.find((r) => normKey(r.qNo) === nQ && (!usedRowNums || !usedRowNums.has(r.rowNum)));
        if (looseQ) return looseQ;
    }
    if (nG) {
        const byG = rows.find((r) => normKey(r.groupId) === nG && (!usedRowNums || !usedRowNums.has(r.rowNum)));
        if (byG) return byG;
    }
    return undefined;
}

export interface ExcelHydrationOptions {
    overrideClassification?: boolean;
    preserveExisting?: boolean;
    levels?: any[];
    papers?: any[];
}

function normLabel(s: string | undefined | null): string {
    return (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function stripPaperPrefix(s: string | undefined | null): string {
    return normLabel(s).replace(/^paper\s*\d+\s*[-–:]\s*/i, '').trim();
}

export function findMasterLevelMatch(levels: any[] | undefined, levelName?: string, qualification?: string): any | null {
    if (!levels || levels.length === 0 || !levelName) return null;
    const target = normLabel(levelName);
    if (!target) return null;
    const qual = normLabel(qualification);
    const exact = levels.find((l) => normLabel(l?.name) === target);
    if (exact) return exact;
    if (qual) {
        const withQual = levels.find((l) => normLabel(l?.name) === `${qual} ${target}`);
        if (withQual) return withQual;
    }
    const noQualTarget = target.replace(/^(ca|cma|cs)\s+/, '');
    return levels.find((l) => normLabel(l?.name).replace(/^(ca|cma|cs)\s+/, '') === noQualTarget) || null;
}

export function findMasterPaperMatch(papers: any[] | undefined, paperName?: string, levelId?: string | number | null): any | null {
    if (!papers || papers.length === 0 || !paperName) return null;
    const target = normLabel(paperName);
    const targetStripped = stripPaperPrefix(paperName);
    if (!target) return null;

    const searchPool = levelId
        ? [
            papers.filter((p) => String(p?.level) === String(levelId) || String(p?.level_id) === String(levelId)),
            papers,
          ]
        : [papers];

    for (const pool of searchPool) {
        const exact = pool.find((p) => normLabel(p?.name) === target);
        if (exact) return exact;
        const bySuffix = pool.find((p) => stripPaperPrefix(p?.name) === targetStripped);
        if (bySuffix) return bySuffix;
    }
    return null;
}

export function applyParsedExcelTablesToPayload(
    payload: any,
    rows: ParsedExcelQuestionRow[],
    options?: ExcelHydrationOptions
): { updatedPayload: any; hydratedCount: number; totalTables: number } {
    if (!payload?.sections || !Array.isArray(payload.sections) || rows.length === 0) {
        return { updatedPayload: payload, hydratedCount: 0, totalTables: 0 };
    }

    const nextPayload = JSON.parse(JSON.stringify(payload));
    const overrideCls = Boolean(options?.overrideClassification ?? nextPayload.override_classification);
    if (options?.overrideClassification !== undefined) {
        nextPayload.override_classification = overrideCls;
    }

    const masterLevels = options?.levels;
    const masterPapers = options?.papers;

    const applyRowMetadata = (targetQ: any, row: ParsedExcelQuestionRow): boolean => {
        let changed = false;
        const canOverwrite = !overrideCls && !options?.preserveExisting;

        if (!overrideCls && row.hasExplicitSource && row.source) {
            const curSrc = String(targetQ.source || '').trim();
            if (!options?.preserveExisting || !curSrc || curSrc === 'Mock Test Paper' || curSrc === 'Mock Test Paper – Series I') {
                if (curSrc !== row.source) {
                    targetQ.source = row.source;
                    changed = true;
                }
            }
        } else if (!targetQ.source && row.source) {
            targetQ.source = row.source;
            changed = true;
        }

        if ((canOverwrite && row.hasExplicitLevel && row.level) || (!targetQ.suggested_level_name && row.level)) {
            if (normLabel(targetQ.suggested_level_name) !== normLabel(row.level)) {
                targetQ.suggested_level_name = row.level;
                changed = true;
            }
        }
        const levelHint = targetQ.suggested_level_name || (row.hasExplicitLevel ? row.level : '');
        const matchedLvl = findMasterLevelMatch(masterLevels, levelHint, row.qualification);
        if (matchedLvl) {
            if (String(targetQ.suggested_level_id || '') !== String(matchedLvl.id)) {
                targetQ.suggested_level_id = matchedLvl.id;
                changed = true;
            }
        } else if (!overrideCls && row.hasExplicitLevel && row.level && targetQ.suggested_level_id && masterLevels && masterLevels.length > 0) {
            const existingLvl = masterLevels.find((l) => String(l?.id) === String(targetQ.suggested_level_id));
            if (existingLvl && normLabel(existingLvl.name) !== normLabel(row.level)) {
                targetQ.suggested_level_id = null;
                changed = true;
            }
        }

        if ((canOverwrite && row.hasExplicitPaper && row.paper) || (!targetQ.suggested_paper_name && row.paper)) {
            if (normLabel(targetQ.suggested_paper_name) !== normLabel(row.paper)) {
                targetQ.suggested_paper_name = row.paper;
                changed = true;
            }
        }
        const paperHint = targetQ.suggested_paper_name || (row.hasExplicitPaper ? row.paper : '');
        const matchedPaper = findMasterPaperMatch(masterPapers, paperHint, targetQ.suggested_level_id || matchedLvl?.id);
        if (matchedPaper) {
            if (String(targetQ.suggested_paper_id || '') !== String(matchedPaper.id)) {
                targetQ.suggested_paper_id = matchedPaper.id;
                changed = true;
            }
            if (!targetQ.suggested_level_id && matchedPaper.level) {
                targetQ.suggested_level_id = matchedPaper.level;
                changed = true;
            }
        }

        if ((canOverwrite && row.hasExplicitChapter && row.chapter) || (!targetQ.suggested_chapter_name && row.chapter)) {
            if (normLabel(targetQ.suggested_chapter_name) !== normLabel(row.chapter)) {
                targetQ.suggested_chapter_name = row.chapter;
                targetQ.chapter_name = row.chapter;
                changed = true;
            }
        }
        if ((canOverwrite && row.hasExplicitTopic && row.topic) || (!targetQ.suggested_topic_name && row.topic)) {
            if (normLabel(targetQ.suggested_topic_name) !== normLabel(row.topic)) {
                targetQ.suggested_topic_name = row.topic;
                targetQ.topic_name = row.topic;
                changed = true;
            }
        }

        if ((canOverwrite && row.hasExplicitYear && row.year) || (!targetQ.year && row.year)) {
            if (String(targetQ.year || '').trim() !== String(row.year).trim()) {
                targetQ.year = row.year;
                changed = true;
            }
        }
        if ((canOverwrite && row.hasExplicitAttempt && row.attempt) || (!targetQ.attempt && row.attempt)) {
            if (String(targetQ.attempt || '').trim() !== String(row.attempt).trim()) {
                targetQ.attempt = row.attempt;
                changed = true;
            }
        }
        if (!targetQ.section && row.section) { targetQ.section = row.section; changed = true; }
        if (!targetQ.tags && row.tags) { targetQ.tags = row.tags; changed = true; }
        if (targetQ.is_important === undefined && row.isImportant) { targetQ.is_important = row.isImportant; changed = true; }
        return changed;
    };

    let hydratedCount = 0;
    const usedRowNums = new Set<number>();

    for (const sec of nextPayload.sections) {
        for (const q of sec.questions || []) {
            const subList = q.subquestions || q.sub_questions || [];
            const isScenario = q.question_type === 'CASE_SCENARIO' || !!(q.case_scenario_passage && q.case_scenario_passage.trim());

            if (isScenario) {
                const nG = normKey(q.question_number);
                const groupRows = rows.filter((r) => normKey(r.groupId) === nG);
                const ctxRow = groupRows.find((r) => r.contextTables.length > 0) || groupRows.find((r) => r.hasExplicitSource && r.source) || groupRows[0];
                if (ctxRow) {
                    if (ctxRow.contextTables.length > 0) {
                        q.case_scenario_passage = ctxRow.contextClean || q.case_scenario_passage;
                        q.scenario_table_data = ctxRow.contextTables;
                        q.table_data = ctxRow.contextTables;
                        q.structured_table = ctxRow.contextTables;
                        hydratedCount++;
                    }
                    const metaRow = groupRows.find((r) => r.hasExplicitLevel || r.hasExplicitPaper || r.hasExplicitSource) || ctxRow;
                    if (applyRowMetadata(q, metaRow)) hydratedCount++;
                }
            }

            if (subList.length > 0) {
                const nG = normKey(q.question_number);
                const groupRows = rows.filter((r) => normKey(r.groupId) === nG);
                const matchedGroupRows: ParsedExcelQuestionRow[] = [];

                subList.forEach((sq: any, sIdx: number) => {
                    const sqId = sq.sub_question_number || sq.identifier || '';
                    const row = findMatchingRow(rows, sqId, q.question_number, usedRowNums)
                        || (sIdx < groupRows.length && !usedRowNums.has(groupRows[sIdx].rowNum) ? groupRows[sIdx] : undefined);
                    if (!row) return;
                    usedRowNums.add(row.rowNum);
                    matchedGroupRows.push(row);

                    if (!overrideCls && row.hasExplicitChapter && row.chapter && (!options?.preserveExisting || !sq.suggested_chapter_name)) {
                        if (normLabel(sq.suggested_chapter_name) !== normLabel(row.chapter)) {
                            sq.suggested_chapter_name = row.chapter;
                            sq.chapter_name = row.chapter;
                            hydratedCount++;
                        }
                    }
                    if (!overrideCls && row.hasExplicitTopic && row.topic && (!options?.preserveExisting || !sq.suggested_topic_name)) {
                        if (normLabel(sq.suggested_topic_name) !== normLabel(row.topic)) {
                            sq.suggested_topic_name = row.topic;
                            sq.topic_name = row.topic;
                            hydratedCount++;
                        }
                    }

                    if (row.questionTables.length > 0) {
                        sq.question_text = row.questionClean || sq.question_text;
                        sq.table_data = row.questionTables;
                        sq.structured_table = row.questionTables;
                        hydratedCount++;
                    }
                    if (row.answerTables.length > 0) {
                        if (!sq.matched_answer) sq.matched_answer = {};
                        if (!sq.official_answer) sq.official_answer = {};
                        const cleanAns = row.answerClean || sq.matched_answer.solution_text || sq.matched_answer.answer_text || '';
                        sq.matched_answer.solution_text = cleanAns;
                        sq.matched_answer.answer_text = cleanAns;
                        sq.matched_answer.answer_table_data = row.answerTables;
                        sq.matched_answer.structured_table = row.answerTables;
                        sq.official_answer.solution_text = cleanAns;
                        sq.official_answer.answer_text = cleanAns;
                        sq.official_answer.answer_table_data = row.answerTables;
                        sq.official_answer.structured_table = row.answerTables;
                        hydratedCount++;
                    }
                });

                if (!isScenario) {
                    const metaCandidates = matchedGroupRows.length > 0 ? matchedGroupRows : groupRows;
                    const metaRow = metaCandidates.find((r) => r.hasExplicitLevel || r.hasExplicitPaper || r.hasExplicitSource) || metaCandidates[0];
                    if (metaRow && applyRowMetadata(q, metaRow)) {
                        hydratedCount++;
                    }
                }

                q.subquestions = subList;
                q.sub_questions = subList;
            } else {
                const row = findMatchingRow(rows, q.question_number, undefined, usedRowNums);
                if (row) {
                    usedRowNums.add(row.rowNum);
                    if (!isScenario && row.questionTables.length > 0) {
                        q.question_text = row.questionClean || q.question_text;
                        q.table_data = row.questionTables;
                        q.structured_table = row.questionTables;
                        hydratedCount++;
                    }
                    if (row.answerTables.length > 0) {
                        if (!q.matched_answer) q.matched_answer = {};
                        if (!q.official_answer) q.official_answer = {};
                        const cleanAns = row.answerClean || q.matched_answer.solution_text || q.matched_answer.answer_text || '';
                        q.matched_answer.solution_text = cleanAns;
                        q.matched_answer.answer_text = cleanAns;
                        q.matched_answer.answer_table_data = row.answerTables;
                        q.matched_answer.structured_table = row.answerTables;
                        q.official_answer.solution_text = cleanAns;
                        q.official_answer.answer_text = cleanAns;
                        q.official_answer.answer_table_data = row.answerTables;
                        q.official_answer.structured_table = row.answerTables;
                        hydratedCount++;
                    }
                    if (applyRowMetadata(q, row)) hydratedCount++;
                }
            }
        }
    }

    const totalTables = countPayloadTables(nextPayload);
    return { updatedPayload: nextPayload, hydratedCount, totalTables };
}

function countTablesInVal(raw: any): number {
    if (!raw) return 0;
    let parsed = raw;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return 0;
        }
    }
    if (Array.isArray(parsed)) {
        return parsed.filter((t: any) => t && Array.isArray(t.headers) && t.headers.length > 0).length;
    }
    if (typeof parsed === 'object' && Array.isArray(parsed.headers) && parsed.headers.length > 0) {
        return 1;
    }
    return 0;
}

export function countPayloadTables(payload: any): number {
    let total = 0;
    for (const sec of payload?.sections || []) {
        for (const q of sec?.questions || []) {
            const qT = countTablesInVal(q.table_data || q.structured_table);
            const scT = countTablesInVal(q.scenario_table_data);
            total += qT > 0 ? Math.max(qT, scT) : scT;
            const ans = q.matched_answer || q.official_answer;
            total += countTablesInVal(ans?.answer_table_data || ans?.structured_table);
            for (const sq of q.subquestions || q.sub_questions || []) {
                total += countTablesInVal(sq.table_data || sq.structured_table);
                const sqAns = sq.matched_answer || sq.official_answer;
                total += countTablesInVal(sqAns?.answer_table_data || sqAns?.structured_table);
            }
        }
    }
    return total;
}

export async function hydrateBatchPayloadFromExcelFile(
    batchId: string,
    file: File,
    options?: ExcelHydrationOptions
): Promise<{ hydratedCount: number; totalTables: number }> {
    const rows = await parseExcelOrCsvRowsClient(file);
    if (rows.length === 0) {
        return { hydratedCount: 0, totalTables: 0 };
    }

    const payloadResp = await api.get(`/materials/import-batches/${batchId}/payload/`);
    const existingPayload = payloadResp.data?.payload || payloadResp.data || {};
    const existingTables = countPayloadTables(existingPayload);

    const { updatedPayload, hydratedCount, totalTables } = applyParsedExcelTablesToPayload(existingPayload, rows, options);

    if (totalTables > existingTables || hydratedCount > 0) {
        await api.put(`/materials/import-batches/${batchId}/payload/`, {
            payload: updatedPayload,
        });
    }

    return { hydratedCount, totalTables };
}
