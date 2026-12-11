import { useState, useEffect, useMemo, useRef } from 'react';
import {
    Upload, FileText, Sparkles, CheckCircle2, AlertTriangle,
    RefreshCw, Eye, Trash2, Check,
    Save, Layers, Clock, DollarSign, Database,
    FileSpreadsheet, ShieldCheck, Minimize2, Maximize2,
    BookOpen, Bookmark, ListChecks, Plus, Scissors, CheckCheck, AlertCircle,
    ArrowUp, ArrowDown, FolderPlus, History, Files, X, ExternalLink,
    ChevronUp, ChevronDown, ChevronLeft, ChevronRight, Download
} from 'lucide-react';
import { useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import api from '@/api/axios';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ICAISelection } from '@/components/admin/ICAICascadeSelector';
import {
    hydrateBatchPayloadFromExcelFile,
    parseExcelOrCsvRowsClient,
    applyParsedExcelTablesToPayload,
    findMasterLevelMatch,
    findMasterPaperMatch,
    normalizePayloadTablesInPlace,
    splitTextAndTablesClient,
    countPayloadTables
} from '@/utils/excelTableParser';
import '@/styles/admin/AIQuestionImport.css';

interface QuestionImportJob {
    id: string;
    status: string;
    stage_label: string;
    progress_percent: number;
    error_message?: string;
    ca_level: string;
    exam_session: string;
    exam_year: number;
    source: string;
    maximum_marks?: number;
    duration_minutes?: number;
    question_pdf_filename: string;
    answer_pdf_filename?: string;
    question_pdf_url?: string;
    answer_pdf_url?: string;
    ai_provider: string;
    model_used: string;
    total_input_tokens: number;
    total_output_tokens: number;
    estimated_cost_usd: number;
    processing_time_seconds: number;
    extracted_payload?: any;
    published_question_count: number;
    created_at: string;
}

interface AccountingTable {
    title?: string;
    model_type?: string;
    type?: string;
    headers: string[];
    rows: string[][];
    columns_count?: number;
    rows_count?: number;
}

const normalizeTablesList = (raw: any): AccountingTable[] => {
    if (!raw) return [];
    let parsed = raw;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return [];
        }
    }
    if (Array.isArray(parsed)) {
        return parsed.filter((t: any) => t && Array.isArray(t.headers) && t.headers.length > 0);
    }
    if (typeof parsed === 'object' && Array.isArray(parsed.headers) && parsed.headers.length > 0) {
        return [{ ...parsed, type: parsed.type || 'cursor' }];
    }
    return [];
};

const hasValidTables = (raw: any): boolean => normalizeTablesList(raw).length > 0;

const parseBracketTablesFromText = (
    text: string,
    existingRaw?: any
): { cleanText: string; tables: AccountingTable[]; addedCount: number; error?: string } => {
    const existing = normalizeTablesList(existingRaw);
    if (!text) {
        return { cleanText: '', tables: existing, addedCount: 0 };
    }
    const { cleanText, tables: parsed } = splitTextAndTablesClient(text, existing.length);
    if (parsed.length === 0) {
        return { cleanText: text, tables: existing, addedCount: 0 };
    }
    return {
        cleanText,
        tables: [...existing, ...parsed],
        addedCount: parsed.length,
    };
};

const TABLE_TEMPLATES: { label: string; model_type: string; table: AccountingTable }[] = [
    {
        label: '4-Col Balance Sheet / Trial Balance',
        model_type: 'BALANCE_SHEET_4_COL',
        table: {
            title: 'Balance Sheet / Trial Balance',
            model_type: 'BALANCE_SHEET_4_COL',
            headers: ['Particulars', 'Amount (₹)', 'Particulars', 'Amount (₹)'],
            rows: [
                ['Term Loans (Secured)', '40,00,000', 'Investments (Non-current)', '9,00,000'],
                ['Trade payables', '45,80,000', 'Profit for the year', '32,00,000'],
                ['Cash and Bank Balances', '38,40,000', 'Trade receivables', '49,00,000'],
                ['Staff Advances', '2,20,000', 'Miscellaneous Expenses', '2,32,000'],
                ['Other advances (given by Co.)', '14,88,000', 'Loan from other parties', '8,00,000'],
                ['Provision for Taxation', '10,20,000', 'Provision for Doubtful Debts', '80,000'],
                ['Securities Premium', '19,00,000', 'Stores', '16,00,000'],
                ['Loose Tools', '2,00,000', 'Finished Goods', '30,00,000'],
                ['General Reserve', '62,00,000', 'Plant and Machinery (WDV)', '2,14,00,000']
            ]
        }
    },
    {
        label: 'General Journal Entries',
        model_type: 'JOURNAL_ENTRY',
        table: {
            title: 'Journal Entries',
            model_type: 'JOURNAL_ENTRY',
            headers: ['Date', 'Particulars', 'L.F.', 'Debit (₹)', 'Credit (₹)'],
            rows: [
                ['2026-04-01', 'Bank A/c Dr.', '', '10,00,000', ''],
                ['', '  To Equity Share Capital A/c', '', '', '10,00,000'],
                ['', '(Being share application money received)', '', '', '']
            ]
        }
    },
    {
        label: 'T-Account / Ledger (Dr. & Cr.)',
        model_type: 'LEDGER_ACCOUNT',
        table: {
            title: 'Ledger Account',
            model_type: 'LEDGER_ACCOUNT',
            headers: ['Date (Dr.)', 'Particulars', 'Amount (₹)', 'Date (Cr.)', 'Particulars', 'Amount (₹)'],
            rows: [
                ['01/04/2026', 'To Balance b/d', '5,00,000', '31/03/2027', 'By Purchases A/c', '2,00,000'],
                ['15/06/2026', 'To Sales A/c', '3,50,000', '31/03/2027', 'By Balance c/d', '6,50,000']
            ]
        }
    },
    {
        label: 'Schedule III Balance Sheet / P&L',
        model_type: 'SCHEDULE_III',
        table: {
            title: 'Schedule III Format',
            model_type: 'SCHEDULE_III',
            headers: ['Particulars', 'Note No.', 'Current Period (₹)', 'Previous Period (₹)'],
            rows: [
                ['I. EQUITY AND LIABILITIES', '', '', ''],
                ['(1) Shareholders\' funds', '', '', ''],
                ['  (a) Share capital', '1', '50,00,000', '50,00,000'],
                ['  (b) Reserves and surplus', '2', '24,50,000', '18,20,000'],
                ['II. ASSETS', '', '', ''],
                ['(1) Non-current assets', '', '', ''],
                ['  (a) Property, Plant and Equipment', '3', '65,00,000', '58,00,000']
            ]
        }
    },
    {
        label: 'Multi-Column Investment Account',
        model_type: 'INVESTMENT_ACCOUNT',
        table: {
            title: 'Investment Account (Debentures/Bonds)',
            model_type: 'INVESTMENT_ACCOUNT',
            headers: ['Date', 'Particulars', 'Nominal', 'Interest', 'Cost (₹)', 'Date', 'Particulars', 'Nominal', 'Interest', 'Cost (₹)'],
            rows: [
                ['01/04/26', 'To Bal b/d', '1,00,000', '2,000', '98,000', '30/09/26', 'By Bank (Int.)', '', '6,000', ''],
                ['15/07/26', 'To Bank A/c', '50,000', '1,250', '52,000', '31/03/27', 'By Bal c/d', '1,50,000', '3,000', '1,50,000']
            ]
        }
    },
    {
        label: 'Partnership / Multi-Partner Table',
        model_type: 'PARTNERSHIP_TABLE',
        table: {
            title: 'Partners Capital Account',
            model_type: 'PARTNERSHIP_TABLE',
            headers: ['Particulars', 'Partner A (₹)', 'Partner B (₹)', 'Partner C (₹)'],
            rows: [
                ['Balance b/d', '5,00,000', '3,00,000', '2,00,000'],
                ['Interest on Capital @ 6%', '30,00,000', '18,00,000', '12,00,000'],
                ['Share of Profit', '1,20,000', '80,000', '40,000'],
                ['Less: Drawings', '(50,000)', '(30,000)', '(20,000)']
            ]
        }
    }
];

// Helper to parse question text into stem and post-table requirements
const getQuestionStemAndPost = (q: any) => {
    if (!q) return { stem: '', post: '', isInlineMode: false };
    const fullText = q.question_text || '';
    const tbls = normalizeTablesList(q.structured_table || q.table_data);
    if (/\[TABLE(?:[_-]\d+)?\]/i.test(fullText) || tbls.length > 1) {
        return { stem: fullText, post: '', isInlineMode: true };
    }
    if (q.post_table_text !== undefined && q.post_table_text !== null && q.post_table_text !== '') {
        return { stem: fullText, post: q.post_table_text, isInlineMode: false };
    }
    // If question has a single accounting table and text contains multiple paragraphs with follow-up instructions:
    if (tbls.length === 1 && fullText.includes('\n')) {
        const paragraphs = fullText.split(/\n\n+/);
        if (paragraphs.length >= 2) {
            const first = paragraphs[0].trim();
            const rest = paragraphs.slice(1).join('\n\n').trim();
            if (/(?:ascertain|calculate|prepare|compute|state|determine|discounted rates|required|you are required|find out|show the)/i.test(rest)) {
                return { stem: first, post: rest, isInlineMode: false };
            }
        }
    }
    return { stem: fullText, post: '', isInlineMode: true };
};

// Helper: Visual Inline Preview rendering [TABLE-1], [TABLE_1], [TABLE] placeholders cleanly
function InlineTablePreview({
    text,
    tableData,
    fallbackTableData,
    title = 'Formatted Preview (Student View)',
    accent = '#4f46e5',
}: {
    text: string;
    tableData: any;
    fallbackTableData?: any;
    title?: string;
    accent?: string;
}) {
    const primaryTables = normalizeTablesList(tableData);
    const fallbackTables = normalizeTablesList(fallbackTableData);
    const tables = primaryTables;
    const hasPlaceholder = /\[TABLE(?:[_-]\d+)?\]/i.test(text || '');
    const [expanded, setExpanded] = useState(true);

    const matchedCount = useMemo(() => {
        if (tables.length > 0) return tables.length;
        if (!hasPlaceholder || fallbackTables.length === 0) return 0;
        const matches = [...String(text || '').matchAll(/\[TABLE(?:[_-](\d+))?\]/gi)];
        let cnt = 0;
        let sIdx = 0;
        for (const m of matches) {
            const idx = m[1] ? parseInt(m[1], 10) - 1 : sIdx++;
            if (fallbackTables[idx]) cnt++;
        }
        return cnt;
    }, [tables.length, hasPlaceholder, fallbackTables, text]);

    if (tables.length === 0 && !hasPlaceholder) return null;

    const renderTableBlock = (t: AccountingTable, key: string | number, badge?: string) => (
        <div
            key={key}
            style={{
                margin: '0.6rem 0',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                overflow: 'hidden',
                background: '#ffffff',
                boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
            }}
        >
            {badge && (
                <div style={{ padding: '0.2rem 0.6rem', background: '#f1f5f9', borderBottom: '1px solid #e2e8f0', fontSize: '0.68rem', fontWeight: 700, color: '#475569', display: 'flex', justifyContent: 'space-between' }}>
                    <span>📊 {badge}</span>
                    <span>{(t.rows || []).length} rows × {(t.headers || []).length} cols</span>
                </div>
            )}
            <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem' }}>
                    <thead>
                        <tr style={{ background: '#1e293b', color: '#ffffff' }}>
                            {(t.headers || []).map((h, hi) => (
                                <th key={hi} style={{ padding: '0.45rem 0.65rem', textAlign: 'left', fontWeight: 700, borderRight: '1px solid rgba(255,255,255,0.12)' }}>
                                    {h}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {(t.rows || []).map((row, ri) => (
                            <tr key={ri} style={{ background: ri % 2 === 0 ? '#ffffff' : '#f8fafc', borderTop: '1px solid #e2e8f0' }}>
                                {(t.headers || []).map((_, ci) => (
                                    <td key={ci} style={{ padding: '0.4rem 0.65rem', color: '#1e293b', borderRight: '1px solid #e2e8f0' }}>
                                        {(row && row[ci]) ?? ''}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );

    const renderContent = () => {
        if (!text) {
            return tables.map((t, idx) => renderTableBlock(t, `unplaced-${idx}`, `Table #${idx + 1} [TABLE-${idx + 1}]`));
        }
        if (!hasPlaceholder) {
            return (
                <>
                    <div style={{ whiteSpace: 'pre-wrap' }}>{text}</div>
                    {tables.map((t, idx) => renderTableBlock(t, `tail-${idx}`, `Table #${idx + 1}`))}
                </>
            );
        }

        const parts = text.split(/(\[TABLE(?:[_-]\d+)?\])/gi);
        let seqIdx = 0;
        const usedPrimaryIndices = new Set<number>();

        const rendered = parts.map((part, pIdx) => {
            if (/^\[TABLE(?:[_-]\d+)?\]$/i.test(part)) {
                const numMatch = part.match(/\d+/);
                const idx = numMatch ? parseInt(numMatch[0], 10) - 1 : seqIdx++;
                const primaryT = tables[idx];
                if (primaryT) {
                    usedPrimaryIndices.add(idx);
                    return renderTableBlock(primaryT, `inline-${pIdx}`, `Table #${idx + 1} (${part})`);
                }
                const fallbackT = fallbackTables[idx];
                if (fallbackT) {
                    return renderTableBlock(fallbackT, `fallback-${pIdx}`, `Referenced Table #${idx + 1} (${part})`);
                }
                return (
                    <span key={`ref-${pIdx}`} style={{ display: 'inline-block', padding: '0.1rem 0.4rem', background: '#f1f5f9', color: '#475569', border: '1px solid #cbd5e1', borderRadius: '4px', fontSize: '0.72rem', fontWeight: 600 }}>
                        {part}
                    </span>
                );
            }
            return part ? <span key={`txt-${pIdx}`} style={{ whiteSpace: 'pre-wrap' }}>{part}</span> : null;
        });

        const leftoverTables = tables
            .map((t, idx) => ({ t, idx }))
            .filter(({ idx }) => !usedPrimaryIndices.has(idx));

        return (
            <>
                <div>{rendered}</div>
                {leftoverTables.map(({ t, idx }) => renderTableBlock(t, `extra-${idx}`, `Table #${idx + 1} [TABLE-${idx + 1}]`))}
            </>
        );
    };

    return (
        <div style={{ marginTop: '0.55rem', border: `1px solid ${accent}33`, borderRadius: '10px', background: '#fafbff', overflow: 'hidden' }}>
            <div
                onClick={() => setExpanded(!expanded)}
                style={{
                    padding: '0.4rem 0.75rem',
                    background: `${accent}0f`,
                    borderBottom: expanded ? `1px solid ${accent}22` : 'none',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    cursor: 'pointer',
                    userSelect: 'none',
                }}
            >
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.76rem', fontWeight: 800, color: accent }}>
                    <Eye size={14} />
                    <span>{title}</span>
                    {matchedCount > 0 && (
                        <span style={{ fontSize: '0.68rem', background: '#ffffff', border: `1px solid ${accent}33`, padding: '0.05rem 0.45rem', borderRadius: '9999px' }}>
                            {matchedCount} {matchedCount === 1 ? 'Table' : 'Tables'} Rendered
                        </span>
                    )}
                </div>
                <span style={{ fontSize: '0.72rem', fontWeight: 700, color: accent }}>
                    {expanded ? 'Hide Preview ▲' : 'Show Preview ▼'}
                </span>
            </div>
            {expanded && (
                <div style={{ padding: '0.75rem', fontSize: '0.84rem', lineHeight: 1.5, color: '#1e293b', maxHeight: '420px', overflowY: 'auto' }}>
                    {renderContent()}
                </div>
            )}
        </div>
    );
}

// Helper: Instant banner when user types or pastes [TABLE]...[/TABLE], HTML, or Markdown pipe table syntax in any textarea
function BracketTableConvertBanner({
    text,
    onConvert,
}: {
    text: string;
    onConvert: () => void;
}) {
    if (!text) return null;
    const { tables } = splitTextAndTablesClient(text);
    if (tables.length === 0) return null;
    return (
        <div style={{
            marginTop: '0.4rem',
            padding: '0.5rem 0.75rem',
            background: '#eef2ff',
            border: '1px solid #a5b4fc',
            borderRadius: '8px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '0.5rem',
        }}>
            <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#3730a3' }}>
                ✨ Detected {tables.length} inline table{tables.length > 1 ? 's' : ''} ready to extract
            </span>
            <button
                type="button"
                onClick={onConvert}
                style={{
                    background: '#4f46e5',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '6px',
                    padding: '0.3rem 0.75rem',
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                }}
            >
                Convert to Editable Table{tables.length > 1 ? 's' : ''} →
            </button>
        </div>
    );
}

function SingleAccountingTableEditor({
    table,
    onChange,
    onDelete,
    label = 'Financial / Accounting Table',
    tableIndex = 0,
    totalTables = 1,
}: {
    table: AccountingTable;
    onChange: (t: AccountingTable) => void;
    onDelete: () => void;
    label?: string;
    tableIndex?: number;
    totalTables?: number;
}) {
    const [showTemplatePicker, setShowTemplatePicker] = useState(false);

    // Determine model type badge text
    const modelBadge = table.headers.length === 4 && /particulars/i.test(table.headers[0] || '') && /particulars/i.test(table.headers[2] || '')
        ? '4-Col Balance Sheet / Trial Balance'
        : table.headers.some(h => /debit/i.test(h)) && table.headers.some(h => /credit/i.test(h))
            ? 'Journal Entry'
            : table.headers.some(h => /dr/i.test(h)) && table.headers.some(h => /cr/i.test(h))
                ? 'T-Account Ledger'
                : table.headers.some(h => /note no/i.test(h))
                    ? 'Schedule III Financial Statement'
                    : `${table.headers.length}-Column Table`;

    // Helper to clean malformed currency glyphs (e.g. backticks from PDF fonts -> ₹)
    const cleanCurrencyText = (str: string) => {
        if (!str) return '';
        return str
            .replace(/\(`\s*in\b/gi, '(₹ in')
            .replace(/\(Rs\.?\s*in\b/gi, '(₹ in')
            .replace(/(?<=[(\s]|^)[`']\s*(?=in\s+(?:lakh|crore|thousand|hundred|rupee|mn|cr|rs))/gi, '₹ ')
            .replace(/[`']\s*lakh/gi, '₹ lakh')
            .replace(/[`']\s*crore/gi, '₹ crore')
            .replace(/(?<=[(\s]|^)[`']\s*(?=\d)/g, '₹ ')
            .replace(/\bRs\.?\s*(?=\d)/gi, '₹ ')
            .replace(/\bINR\s*(?=\d)/gi, '₹ ');
    };

    const handleHeaderChange = (colIdx: number, val: string) => {
        const updated = { ...table };
        updated.headers = [...updated.headers];
        updated.headers[colIdx] = cleanCurrencyText(val);
        onChange(updated);
    };

    const handleCellChange = (rowIdx: number, colIdx: number, val: string) => {
        const updated = { ...table };
        updated.rows = updated.rows.map((r, ri) => (ri === rowIdx ? [...r] : r));
        updated.rows[rowIdx][colIdx] = cleanCurrencyText(val);
        onChange(updated);
    };

    const handleAddRow = () => {
        const updated = { ...table };
        const newRow = new Array(updated.headers.length).fill('');
        updated.rows = [...(updated.rows || []), newRow];
        onChange(updated);
    };

    const handleDeleteRow = (rowIdx: number) => {
        const updated = { ...table };
        updated.rows = updated.rows.filter((_, ri) => ri !== rowIdx);
        onChange(updated);
    };

    const handleMoveRowUp = (rowIdx: number) => {
        if (rowIdx <= 0) return;
        const updated = { ...table };
        const rows = [...(updated.rows || [])];
        const temp = rows[rowIdx - 1];
        rows[rowIdx - 1] = rows[rowIdx];
        rows[rowIdx] = temp;
        updated.rows = rows;
        onChange(updated);
    };

    const handleMoveRowDown = (rowIdx: number) => {
        if (!table.rows || rowIdx >= table.rows.length - 1) return;
        const updated = { ...table };
        const rows = [...(updated.rows || [])];
        const temp = rows[rowIdx + 1];
        rows[rowIdx + 1] = rows[rowIdx];
        rows[rowIdx] = temp;
        updated.rows = rows;
        onChange(updated);
    };

    const handleAddColumn = () => {
        const updated = { ...table };
        const newColNum = updated.headers.length + 1;
        updated.headers = [...updated.headers, `Column ${newColNum}`];
        updated.rows = (updated.rows || []).map(r => [...r, '']);
        onChange(updated);
    };

    const handleDeleteColumn = (colIdx: number) => {
        if (table.headers.length <= 1) return;
        const updated = { ...table };
        updated.headers = updated.headers.filter((_, ci) => ci !== colIdx);
        updated.rows = (updated.rows || []).map(r => r.filter((_, ci) => ci !== colIdx));
        onChange(updated);
    };

    const isCellUncertain = (cellVal: string, colHeader: string, row: string[]) => {
        if (!cellVal || !cellVal.trim()) {
            const hasOtherData = row.some(c => (c || '').trim().length > 0);
            return hasOtherData && /amount|₹|\brs\b|particulars|debit|credit/i.test(colHeader || '');
        }
        const trimmed = cellVal.trim();
        if (trimmed.includes('?') || trimmed.toLowerCase().includes('uncertain') || trimmed === '[?]') {
            return true;
        }
        if (/particulars|description|account|item|detail|narration|head/i.test(colHeader || '')) {
            return false;
        }
        const isAmountCol = !/particulars|description|account/i.test(colHeader || '') && /amount|₹|\brs\.?\b|\bdebit\b|\bcredit\b|\bdr\b|\bcr\b|balance|total|cost|nominal|value|\blakh\b|\bcrore\b/i.test(colHeader || '');
        if (isAmountCol && /[^0-9,\.\(\)\s\-\/₹%]/.test(trimmed)) {
            return true;
        }
        return false;
    };

    const handleApplyTemplate = (tmpl: typeof TABLE_TEMPLATES[0]) => {
        onChange(JSON.parse(JSON.stringify(tmpl.table)));
        setShowTemplatePicker(false);
    };

    return (
        <div style={{ marginTop: '0.6rem', border: '1px solid #cbd5e1', borderRadius: '10px', background: '#ffffff', overflow: 'hidden', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
            {/* Table Control Header */}
            <div style={{
                background: '#f8fafc',
                padding: '0.5rem 0.8rem',
                borderBottom: '1px solid #e2e8f0',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '0.5rem'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '0.8rem', fontWeight: 800, color: '#1e293b' }}>
                        📊 {totalTables > 1 ? `${label} #${tableIndex + 1}` : label}
                    </span>
                    <span style={{ fontSize: '0.68rem', fontWeight: 800, background: '#dcfce7', color: '#15803d', padding: '0.12rem 0.45rem', borderRadius: '4px', fontFamily: 'monospace' }}>
                        [TABLE-{tableIndex + 1}]
                    </span>
                    <span style={{ fontSize: '0.7rem', fontWeight: 700, background: '#e0e7ff', color: '#4338ca', padding: '0.15rem 0.5rem', borderRadius: '4px' }}>
                        {modelBadge}
                    </span>
                    <span style={{ fontSize: '0.7rem', color: '#64748b' }}>
                        ({(table.rows || []).length} rows × {table.headers.length} cols)
                    </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', position: 'relative' }}>
                    <button
                        type="button"
                        onClick={handleAddRow}
                        style={{ background: '#ffffff', border: '1px solid #cbd5e1', padding: '0.25rem 0.6rem', borderRadius: '5px', fontSize: '0.75rem', fontWeight: 600, color: '#334155', cursor: 'pointer' }}
                    >
                        + Add Row
                    </button>
                    <button
                        type="button"
                        onClick={handleAddColumn}
                        style={{ background: '#ffffff', border: '1px solid #cbd5e1', padding: '0.25rem 0.6rem', borderRadius: '5px', fontSize: '0.75rem', fontWeight: 600, color: '#334155', cursor: 'pointer' }}
                    >
                        + Add Col
                    </button>

                    <button
                        type="button"
                        onClick={() => setShowTemplatePicker(!showTemplatePicker)}
                        style={{ background: '#ffffff', border: '1px solid #cbd5e1', padding: '0.25rem 0.6rem', borderRadius: '5px', fontSize: '0.75rem', fontWeight: 600, color: '#4f46e5', cursor: 'pointer' }}
                    >
                        Template ▾
                    </button>

                    {showTemplatePicker && (
                        <div style={{
                            position: 'absolute',
                            right: 0,
                            top: '100%',
                            marginTop: '4px',
                            background: '#ffffff',
                            border: '1px solid #cbd5e1',
                            borderRadius: '8px',
                            boxShadow: '0 10px 25px -5px rgba(0,0,0,0.15)',
                            zIndex: 50,
                            width: '280px',
                            padding: '0.4rem',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '2px'
                        }}>
                            <div style={{ padding: '0.35rem 0.5rem', fontSize: '0.725rem', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase' }}>
                                Replace with CA Model:
                            </div>
                            {TABLE_TEMPLATES.map((tmpl, tIdx) => (
                                <button
                                    key={tIdx}
                                    type="button"
                                    onClick={() => handleApplyTemplate(tmpl)}
                                    style={{
                                        textAlign: 'left',
                                        padding: '0.45rem 0.6rem',
                                        background: 'none',
                                        border: 'none',
                                        borderRadius: '6px',
                                        fontSize: '0.8rem',
                                        color: '#1e293b',
                                        fontWeight: 600,
                                        cursor: 'pointer',
                                        display: 'flex',
                                        flexDirection: 'column'
                                    }}
                                    onMouseEnter={(e) => (e.currentTarget.style.background = '#f1f5f9')}
                                    onMouseLeave={(e) => (e.currentTarget.style.background = 'none')}
                                >
                                    <span>{tmpl.label}</span>
                                    <span style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 400 }}>
                                        {tmpl.table.headers.join(' | ')}
                                    </span>
                                </button>
                            ))}
                        </div>
                    )}

                    <button
                        type="button"
                        onClick={() => {
                            if (window.confirm('Delete this table?')) {
                                onDelete();
                            }
                        }}
                        style={{ background: '#fee2e2', border: '1px solid #fecaca', padding: '0.25rem 0.5rem', borderRadius: '5px', fontSize: '0.75rem', fontWeight: 600, color: '#b91c1c', cursor: 'pointer' }}
                        title="Delete Table"
                    >
                        <Trash2 size={13} />
                    </button>
                </div>
            </div>

            {/* Editable Table Matrix */}
            <div style={{ overflowX: 'auto', maxHeight: '400px' }}>
                <table className="ai-financial-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                        <tr>
                            <th style={{ width: '36px', textAlign: 'center', background: '#f1f5f9', color: '#94a3b8', fontSize: '0.7rem' }}>
                                #
                            </th>
                            {table.headers.map((h: string, hi: number) => {
                                const cleanH = cleanCurrencyText(h || '');
                                const isAmount = !/particulars|description|account|item|detail|narration|head/i.test(cleanH) && /amount|₹|\brs\.?\b|\bdebit\b|\bcredit\b|\bdr\b|\bcr\b|balance|total|cost|nominal|value|\blakh\b|\bcrore\b/i.test(cleanH);
                                return (
                                    <th key={hi} style={{ padding: '0.35rem 0.5rem', background: '#f1f5f9', border: '1px solid #cbd5e1' }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                                            <input
                                                type="text"
                                                value={cleanH}
                                                onChange={(e) => handleHeaderChange(hi, e.target.value)}
                                                style={{
                                                    fontWeight: 700,
                                                    fontSize: '0.8rem',
                                                    color: '#0f172a',
                                                    border: '1px solid transparent',
                                                    background: 'transparent',
                                                    width: '100%',
                                                    textAlign: isAmount ? 'right' : 'left'
                                                }}
                                            />
                                            {table.headers.length > 1 && (
                                                <button
                                                    type="button"
                                                    onClick={() => handleDeleteColumn(hi)}
                                                    style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '0 2px' }}
                                                    title="Delete this column"
                                                >
                                                    ×
                                                </button>
                                            )}
                                        </div>
                                    </th>
                                );
                            })}
                            <th style={{ width: '80px', background: '#f1f5f9', textAlign: 'center', fontSize: '0.7rem', color: '#94a3b8' }}>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {(table.rows || []).map((row: string[], ri: number) => (
                            <tr key={ri}>
                                <td style={{ textAlign: 'center', fontSize: '0.7rem', color: '#94a3b8', background: '#f8fafc', border: '1px solid #cbd5e1', userSelect: 'none' }}>
                                    {ri + 1}
                                </td>
                                {table.headers.map((_, ci: number) => {
                                    const rawCell = (row && row[ci]) !== undefined ? row[ci] : '';
                                    const cell = cleanCurrencyText(rawCell);
                                    const colH = cleanCurrencyText(table.headers[ci] || '');
                                    const isAmountCol = !/particulars|description|account|item|detail|narration|head/i.test(colH) && /amount|₹|\brs\.?\b|\bdebit\b|\bcredit\b|\bdr\b|\bcr\b|balance|total|cost|nominal|value|\blakh\b|\bcrore\b/i.test(colH);
                                    const uncertain = isCellUncertain(cell, colH, row);
                                    return (
                                        <td key={ci} className={uncertain ? 'ai-table-cell-uncertain' : ''} style={{ padding: '0.2rem 0.4rem', border: '1px solid #cbd5e1', position: 'relative' }}>
                                            <input
                                                type="text"
                                                value={cell}
                                                onChange={(e) => handleCellChange(ri, ci, e.target.value)}
                                                style={{
                                                    textAlign: isAmountCol ? 'right' : 'left',
                                                    fontFamily: isAmountCol ? 'monospace, ui-monospace' : 'inherit',
                                                    fontSize: '0.825rem',
                                                    width: '100%',
                                                    background: 'transparent',
                                                    border: 'none',
                                                    outline: 'none'
                                                }}
                                            />
                                            {uncertain && (
                                                <span className="ai-uncertain-badge" title="Flagged for human review: check original PDF value">?</span>
                                            )}
                                        </td>
                                    );
                                })}
                                <td style={{ textAlign: 'center', padding: '0.2rem', border: '1px solid #cbd5e1', background: '#ffffff' }}>
                                    <div className="ai-table-row-actions">
                                        <button
                                            type="button"
                                            className="ai-table-row-btn"
                                            onClick={() => handleMoveRowUp(ri)}
                                            disabled={ri === 0}
                                            title="Move row up"
                                        >
                                            <ArrowUp size={13} />
                                        </button>
                                        <button
                                            type="button"
                                            className="ai-table-row-btn"
                                            onClick={() => handleMoveRowDown(ri)}
                                            disabled={ri === (table.rows || []).length - 1}
                                            title="Move row down"
                                        >
                                            <ArrowDown size={13} />
                                        </button>
                                        <button
                                            type="button"
                                            className="ai-table-row-btn"
                                            onClick={() => handleDeleteRow(ri)}
                                            title="Delete row"
                                            style={{ color: '#ef4444' }}
                                        >
                                            <Trash2 size={13} />
                                        </button>
                                    </div>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

function AccountingTableEditor({
    table,
    onChange,
    label = 'Financial / Accounting Table',
    textValue,
    onTextChange,
}: {
    table: AccountingTable | AccountingTable[] | null | undefined;
    onChange: (t: any, updatedText?: string) => void;
    label?: string;
    textValue?: string;
    onTextChange?: (nextText: string) => void;
}) {
    const [showTemplatePicker, setShowTemplatePicker] = useState(false);
    const [showPasteModal, setShowPasteModal] = useState(false);
    const [pasteText, setPasteText] = useState(
        "[TABLE]\nParticulars | Amount\nDeferred Tax Assets (Dr.) | 1,20,000\nDeferred Tax Liabilities (Cr.) | 2,10,000\n[/TABLE]"
    );
    const [pasteErr, setPasteErr] = useState<string | null>(null);

    const tables = normalizeTablesList(table);

    const handleAddParsedBracketTable = () => {
        setPasteErr(null);
        let raw = pasteText.trim();
        if (!raw) {
            setPasteErr('Please enter table lines separated by |.');
            return;
        }
        // Auto-wrap in [TABLE]...[/TABLE] if user pasted pipe rows without tags
        if (!/\[TABLE\]/i.test(raw)) {
            raw = `[TABLE]\n${raw}\n[/TABLE]`;
        }
        const res = parseBracketTablesFromText(raw, tables);
        if (res.error) {
            setPasteErr(res.error);
            return;
        }
        if (res.addedCount === 0) {
            setPasteErr('Could not parse any valid rows. First line = headers, next lines = rows with |.');
            return;
        }
        let nextText: string | undefined;
        if (textValue !== undefined) {
            let working = textValue;
            for (let idx = tables.length + 1; idx <= res.tables.length; idx++) {
                const token = `[TABLE-${idx}]`;
                if (!working.includes(token)) {
                    const sep = working && !working.endsWith('\n') ? '\n\n' : '';
                    working = `${working}${sep}${token}`;
                }
            }
            if (working !== textValue) {
                nextText = working;
            }
        }
        onChange(res.tables, nextText);
        if (nextText !== undefined && onTextChange) {
            onTextChange(nextText);
        }
        setShowPasteModal(false);
    };

    const appendTemplateTable = (tmpl: typeof TABLE_TEMPLATES[0]) => {
        const cloned: AccountingTable = { ...JSON.parse(JSON.stringify(tmpl.table)), type: 'cursor' };
        const updated = [...tables, cloned];
        let nextText: string | undefined;
        if (textValue !== undefined) {
            const nextToken = `[TABLE-${updated.length}]`;
            const sep = textValue && !textValue.endsWith('\n') ? '\n\n' : '';
            if (!textValue.includes(nextToken)) {
                nextText = `${textValue}${sep}${nextToken}`;
            }
        }
        onChange(updated, nextText);
        if (nextText !== undefined && onTextChange) {
            onTextChange(nextText);
        }
        setShowTemplatePicker(false);
    };

    const renderAddControls = () => (
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap', position: 'relative' }}>
            <button
                type="button"
                onClick={() => {
                    setShowPasteModal(!showPasteModal);
                    setShowTemplatePicker(false);
                }}
                style={{
                    background: '#f5f3ff',
                    color: '#6d28d9',
                    border: '1px solid #ddd6fe',
                    padding: '0.32rem 0.65rem',
                    borderRadius: '6px',
                    fontSize: '0.76rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                }}
            >
                <span>+ Paste [TABLE]...[/TABLE]</span>
            </button>

            <button
                type="button"
                onClick={() => {
                    setShowTemplatePicker(!showTemplatePicker);
                    setShowPasteModal(false);
                }}
                style={{
                    background: '#eef2ff',
                    color: '#4f46e5',
                    border: '1px solid #c7d2fe',
                    padding: '0.32rem 0.7rem',
                    borderRadius: '6px',
                    fontSize: '0.76rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                }}
            >
                <span>{tables.length > 0 ? `+ Add Table (#${tables.length + 1})` : '+ Insert Accounting Table'}</span>
            </button>

            {showTemplatePicker && (
                <div style={{
                    position: 'absolute',
                    right: 0,
                    top: '100%',
                    marginTop: '4px',
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    borderRadius: '8px',
                    boxShadow: '0 10px 25px -5px rgba(0,0,0,0.15)',
                    zIndex: 60,
                    width: '280px',
                    padding: '0.4rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '2px'
                }}>
                    <div style={{ padding: '0.35rem 0.5rem', fontSize: '0.725rem', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase' }}>
                        Select CA Accounting Model:
                    </div>
                    {TABLE_TEMPLATES.map((tmpl, tIdx) => (
                        <button
                            key={tIdx}
                            type="button"
                            onClick={() => appendTemplateTable(tmpl)}
                            style={{
                                textAlign: 'left',
                                padding: '0.45rem 0.6rem',
                                background: 'none',
                                border: 'none',
                                borderRadius: '6px',
                                fontSize: '0.8rem',
                                color: '#1e293b',
                                fontWeight: 600,
                                cursor: 'pointer',
                                display: 'flex',
                                flexDirection: 'column',
                                transition: 'background 0.15s ease'
                            }}
                            onMouseEnter={(e) => (e.currentTarget.style.background = '#f1f5f9')}
                            onMouseLeave={(e) => (e.currentTarget.style.background = 'none')}
                        >
                            <span>{tmpl.label}</span>
                            <span style={{ fontSize: '0.7rem', color: '#64748b', fontWeight: 400 }}>
                                {tmpl.table.headers.join(' | ')}
                            </span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );

    const renderPasteBox = () => showPasteModal && (
        <div style={{ marginTop: '0.6rem', padding: '0.75rem', background: '#f8fafc', border: '1px solid #c7d2fe', borderRadius: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem' }}>
                <span style={{ fontSize: '0.76rem', fontWeight: 700, color: '#3730a3' }}>
                    Paste [TABLE]...[/TABLE] Syntax (columns separated by &quot;|&quot;)
                </span>
                <button type="button" onClick={() => setShowPasteModal(false)} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: '0.8rem' }}>✕</button>
            </div>
            <textarea
                rows={5}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontFamily: 'monospace', fontSize: '0.78rem', lineHeight: 1.45 }}
            />
            {pasteErr && <div style={{ color: '#dc2626', fontSize: '0.74rem', marginTop: '0.25rem' }}>{pasteErr}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.45rem' }}>
                <button type="button" onClick={() => setShowPasteModal(false)} style={{ padding: '0.25rem 0.65rem', fontSize: '0.74rem', borderRadius: '5px', border: '1px solid #cbd5e1', background: '#ffffff', cursor: 'pointer' }}>Cancel</button>
                <button type="button" onClick={handleAddParsedBracketTable} style={{ padding: '0.25rem 0.75rem', fontSize: '0.74rem', fontWeight: 700, borderRadius: '5px', border: 'none', background: '#4f46e5', color: '#ffffff', cursor: 'pointer' }}>
                    Add Table to {label}
                </button>
            </div>
        </div>
    );

    if (tables.length === 0) {
        return (
            <div style={{ marginTop: '0.6rem', padding: '0.85rem', background: '#f8fafc', border: '1px dashed #cbd5e1', borderRadius: '10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.825rem', color: '#475569', fontWeight: 600 }}>
                        <FileSpreadsheet size={16} color="#64748b" />
                        <span>No table attached to {label.toLowerCase()}</span>
                    </div>
                    {renderAddControls()}
                </div>
                {renderPasteBox()}
            </div>
        );
    }

    return (
        <div style={{ marginTop: '0.6rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.35rem' }}>
                <span style={{ fontSize: '0.76rem', fontWeight: 800, color: '#334155' }}>
                    📊 {label} ({tables.length} {tables.length === 1 ? 'Table' : 'Tables'})
                </span>
                {renderAddControls()}
            </div>
            {renderPasteBox()}
            {tables.map((tbl, tIdx) => (
                <SingleAccountingTableEditor
                    key={tIdx}
                    table={tbl}
                    label={label}
                    tableIndex={tIdx}
                    totalTables={tables.length}
                    onChange={(updatedSingle) => {
                        const nextList = tables.map((item, idx) => (idx === tIdx ? updatedSingle : item));
                        onChange(nextList);
                    }}
                    onDelete={() => {
                        const nextList = tables.filter((_, idx) => idx !== tIdx);
                        onChange(nextList.length > 0 ? nextList : null);
                    }}
                />
            ))}
        </div>
    );
}

interface ImportBatchItem {
    id: string;
    name: string;
    status: string;
    stage_label: string;
    progress_percent: number;
    error_message?: string;
    ca_level: string;
    exam_session: string;
    exam_year: number;
    source: string;
    total_documents: number;
    documents_count?: number;
    total_questions_detected: number;
    matched_answers_count: number;
    missing_answers_count: number;
    tables_count: number;
    mcqs_count: number;
    duplicate_candidates_count: number;
    low_confidence_count: number;
    published_questions_count: number;
    created_at: string;
    documents?: {
        id: string;
        filename: string;
        file_url: string;
        file_type: string;
        inferred_type: string;
        page_count: number;
        status: string;
    }[];
    jobs?: any[];
    active_job?: any;
    extracted_payload?: any;
    batch_payload?: any;
    total_input_tokens?: number;
    total_output_tokens?: number;
    estimated_cost_usd?: number;
    processing_time_seconds?: number;
    model_used?: string;
}

export default function AdminAIQuestionImport() {
    const navigate = useNavigate();
    const location = useLocation();
    const [searchParams] = useSearchParams();

    // View mode: 'upload' | 'processing' | 'workspace' | 'history'
    const [viewMode, setViewMode] = useState<'upload' | 'processing' | 'workspace' | 'history'>('upload');

    // Upload mode: 'batch' (multi-pdf) | 'single' (dual dropzones) | 'excel' (direct excel verification)
    const [uploadMode, setUploadMode] = useState<'batch' | 'single' | 'excel'>('batch');
    const [excelFile, setExcelFile] = useState<File | null>(null);
    const [isDraggingExcel, setIsDraggingExcel] = useState(false);
    const [isUploadingExcel, setIsUploadingExcel] = useState(false);
    const [batchFiles, setBatchFiles] = useState<{
        file: File;
        id: string;
        name: string;
        size: number;
        docType: 'QUESTION_PAPER' | 'SUGGESTED_ANSWER' | 'COMBINED';
    }[]>([]);
    const [isDraggingBatch, setIsDraggingBatch] = useState(false);
    const [activeBatch, setActiveBatch] = useState<ImportBatchItem | null>(null);
    const [selectedDocId, setSelectedDocId] = useState<string>('');
    const [historyBatches, setHistoryBatches] = useState<ImportBatchItem[]>([]);
    const [historyTab, setHistoryTab] = useState<'batches' | 'jobs'>('batches');
    const [batchAuditLogs, setBatchAuditLogs] = useState<any[]>([]);
    const [showAuditModal, setShowAuditModal] = useState(false);
    const [loadingAuditLogs, setLoadingAuditLogs] = useState(false);

    // Files state (single mode)
    const [qpFile, setQpFile] = useState<File | null>(null);
    const [ansFile, setAnsFile] = useState<File | null>(null);
    const [isDraggingQp, setIsDraggingQp] = useState(false);
    const [isDraggingAns, setIsDraggingAns] = useState(false);

    const activeDoc = activeBatch?.documents?.find((d: any) => d.id === selectedDocId) || activeBatch?.documents?.[0];

    // Metadata state
    const [selectedQualification, setSelectedQualification] = useState('CA');
    const [caLevel, setCaLevel] = useState('CA Intermediate');
    const [examSession, setExamSession] = useState('May');
    const [examYear, setExamYear] = useState('2026');
    const [source, setSource] = useState('Mock Test Paper – Series I');
    const [excelSource, setExcelSource] = useState('');
    const [icaiFilter, setIcaiFilter] = useState<ICAISelection>({
        levelId: '',
        paperId: '',
        chapterId: '',
        topicId: '',
    });
    const [targetQuestionType, setTargetQuestionType] = useState<'ALL' | 'MCQ' | 'DESCRIPTIVE' | 'CASE_SCENARIO'>('ALL');
    const [overrideExcelClassification, setOverrideExcelClassification] = useState(false);

    const queryClient = useQueryClient();

    // Master Database queries for Qualification -> Level -> Paper cascade
    const { data: levels = [], isLoading: levelsLoading } = useQuery({
        queryKey: ['icai-levels'],
        queryFn: async () => {
            const res = await api.get('/master/levels/?page_size=200');
            return Array.isArray(res.data) ? res.data : (res.data.results || []);
        },
    });

    // Extract unique qualifications from levels
    const qualifications = useMemo(() => {
        const set = new Set<string>();
        (levels || []).forEach((l: any) => {
            if (l.qualification?.trim()) {
                set.add(l.qualification.trim());
            }
        });
        if (set.size === 0) return ['CA', 'CMA', 'CS'];
        return Array.from(set);
    }, [levels]);

    // Filter levels for the selected qualification
    const filteredLevels = useMemo(() => {
        if (!levels || levels.length === 0) return [];
        return levels.filter((l: any) =>
            (l.qualification || 'CA').toUpperCase() === (selectedQualification || 'CA').toUpperCase()
        );
    }, [levels, selectedQualification]);

    // Auto-select initial level when levels load or qualification changes
    useEffect(() => {
        if (filteredLevels.length > 0) {
            const currentMatch = filteredLevels.find((l: any) => String(l.id) === String(icaiFilter.levelId));
            if (!currentMatch) {
                const defaultLvl = filteredLevels.find((l: any) => /intermediate/i.test(l.name)) || filteredLevels[0];
                setIcaiFilter(prev => ({
                    ...prev,
                    levelId: String(defaultLvl.id),
                    paperId: '',
                    chapterId: '',
                    topicId: ''
                }));
                setCaLevel(defaultLvl.name);
            }
        }
    }, [filteredLevels, icaiFilter.levelId]);

    // Query papers for the selected level
    const { data: papers = [], isLoading: papersLoading } = useQuery({
        queryKey: ['icai-papers', icaiFilter.levelId],
        queryFn: async () => {
            if (!icaiFilter.levelId) return [];
            const res = await api.get(`/master/papers/?level_id=${icaiFilter.levelId}&page_size=100`);
            return Array.isArray(res.data) ? res.data : (res.data.results || []);
        },
        enabled: !!icaiFilter.levelId,
    });

    // Query chapters for the selected paper (optional)
    const { data: chapters = [] } = useQuery({
        queryKey: ['icai-chapters', icaiFilter.paperId],
        queryFn: async () => {
            if (!icaiFilter.paperId) return [];
            const res = await api.get(`/master/chapters/?paper_id=${icaiFilter.paperId}&page_size=200`);
            return Array.isArray(res.data) ? res.data : (res.data.results || []);
        },
        enabled: !!icaiFilter.paperId,
    });

    const handleQualificationChange = (qual: string) => {
        setSelectedQualification(qual);
        const matching = (levels || []).filter((l: any) => (l.qualification || 'CA').toUpperCase() === qual.toUpperCase());
        if (matching.length > 0) {
            const first = matching[0];
            setCaLevel(first.name);
            setIcaiFilter({
                levelId: String(first.id),
                paperId: '',
                chapterId: '',
                topicId: ''
            });
        } else {
            setCaLevel('');
            setIcaiFilter({
                levelId: '',
                paperId: '',
                chapterId: '',
                topicId: ''
            });
        }
    };

    const handleLevelChange = (lvlId: string) => {
        const lvl = filteredLevels.find((l: any) => String(l.id) === lvlId);
        setCaLevel(lvl ? lvl.name : '');
        setIcaiFilter(prev => ({
            ...prev,
            levelId: lvlId,
            paperId: '',
            chapterId: '',
            topicId: ''
        }));
    };

    const handlePaperChange = (pId: string) => {
        setIcaiFilter(prev => ({
            ...prev,
            paperId: pId,
            chapterId: '',
            topicId: ''
        }));
    };

    // Active Job
    const [activeJob, setActiveJob] = useState<QuestionImportJob | null>(null);
    const [isStarting, setIsStarting] = useState(false);
    const [isPublishing, setIsPublishing] = useState(false);
    const [isSavingDraft, setIsSavingDraft] = useState(false);
    const [historyJobs, setHistoryJobs] = useState<QuestionImportJob[]>([]);
    const [loadingHistory, setLoadingHistory] = useState(false);

    // Fetch all master papers so name-based Excel levels/papers resolve accurately across CA Final / Foundation / Intermediate
    const { data: allMasterPapers = [] } = useQuery({
        queryKey: ['all-master-papers'],
        queryFn: async () => {
            const res = await api.get('/master/papers/?page_size=500');
            return Array.isArray(res.data) ? res.data : (res.data.results || []);
        },
    });

    // Workspace effective paper & level resolution (batch/job metadata must take priority over upload sidebar defaults)
    const effectivePaperId = useMemo(() => {
        const bPaper = (activeBatch as any)?.paper;
        if (bPaper) return typeof bPaper === 'object' ? String(bPaper.id) : String(bPaper);
        const jPaper = (activeJob as any)?.paper;
        if (jPaper) return typeof jPaper === 'object' ? String(jPaper.id) : String(jPaper);
        const payload = activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload;
        if (payload?.source_format === 'EXCEL' || activeBatch || activeJob) return '';
        return icaiFilter.paperId ? String(icaiFilter.paperId) : '';
    }, [icaiFilter.paperId, activeBatch, activeJob]);

    const effectiveLevelId = useMemo(() => {
        const bLevel = (activeBatch as any)?.level;
        if (bLevel) return typeof bLevel === 'object' ? String(bLevel.id) : String(bLevel);
        const jLevel = (activeJob as any)?.level;
        if (jLevel) return typeof jLevel === 'object' ? String(jLevel.id) : String(jLevel);
        const caLvlName = (activeBatch as any)?.ca_level || (activeJob as any)?.ca_level;
        if (caLvlName) {
            const matchedLvl = findMasterLevelMatch(levels, caLvlName);
            if (matchedLvl?.id) return String(matchedLvl.id);
        }
        const payload = activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload;
        if (payload?.source_format === 'EXCEL' || activeBatch || activeJob) return '';
        return icaiFilter.levelId ? String(icaiFilter.levelId) : '';
    }, [icaiFilter.levelId, activeBatch, activeJob, levels]);

    // Workspace state
    const [selectedQuestionId, setSelectedQuestionId] = useState<string>('');
    const stripRef = useRef<HTMLDivElement>(null);
    const repairTablesInputRef = useRef<HTMLInputElement>(null);
    const [isRepairingTables, setIsRepairingTables] = useState(false);
    const [qTypeFilter, setQTypeFilter] = useState<'ALL' | 'MCQ' | 'SCENARIO' | 'DESCRIPTIVE'>('ALL');
    const [rightMinimized, setRightMinimized] = useState(false);
    const [solutionTab, setSolutionTab] = useState<'OFFICIAL' | 'WORKING_NOTES' | 'AI_EXPLANATION'>('OFFICIAL');
    const [isScenarioCollapsed, setIsScenarioCollapsed] = useState(false);
    const [toastMessage, setToastMessage] = useState<string | null>(null);
    const [qpNumPages, setQpNumPages] = useState(1);
    const [activeSubQuestionIdx, setActiveSubQuestionIdx] = useState<number>(0);
    const [subQuestionViewMode, setSubQuestionViewMode] = useState<'SINGLE' | 'COMBINED'>('SINGLE');
    const [isParentStemCollapsed, setIsParentStemCollapsed] = useState<boolean>(false);

    const activeQuestionObj = useMemo(() => {
        const payload = activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload;
        if (!payload?.sections) return null;
        for (const sec of payload.sections) {
            const match = (sec.questions || []).find((q: any) => q.question_id === selectedQuestionId);
            if (match) return match;
        }
        return payload.sections?.[0]?.questions?.[0] || null;
    }, [activeJob?.extracted_payload, activeBatch?.extracted_payload, activeBatch?.batch_payload, selectedQuestionId]);

    const activeQuestionPaperId = useMemo(() => {
        if (activeQuestionObj?.suggested_paper_id) return String(activeQuestionObj.suggested_paper_id);
        if (activeQuestionObj?.suggested_paper_name) {
            const matchedLvl = activeQuestionObj?.suggested_level_name
                ? findMasterLevelMatch(levels, activeQuestionObj.suggested_level_name)
                : null;
            const candidateLvlId = activeQuestionObj?.suggested_level_id
                ? String(activeQuestionObj.suggested_level_id)
                : (matchedLvl?.id ? String(matchedLvl.id) : (effectiveLevelId || null));
            const matchedPaper = findMasterPaperMatch(
                allMasterPapers,
                activeQuestionObj.suggested_paper_name,
                candidateLvlId
            );
            if (matchedPaper?.id) return String(matchedPaper.id);
        }
        return effectivePaperId;
    }, [activeQuestionObj?.suggested_paper_id, activeQuestionObj?.suggested_paper_name, activeQuestionObj?.suggested_level_id, activeQuestionObj?.suggested_level_name, levels, allMasterPapers, effectiveLevelId, effectivePaperId]);

    const activeQuestionLevelId = useMemo(() => {
        if (activeQuestionObj?.suggested_level_id) return String(activeQuestionObj.suggested_level_id);
        if (activeQuestionObj?.suggested_level_name) {
            const matchedLvl = findMasterLevelMatch(levels, activeQuestionObj.suggested_level_name);
            if (matchedLvl?.id) return String(matchedLvl.id);
        }
        if (activeQuestionPaperId) {
            const pObj = (allMasterPapers || []).find((p: any) => String(p.id) === String(activeQuestionPaperId));
            const parentLvl = pObj?.level;
            if (parentLvl) {
                return typeof parentLvl === 'object' ? String(parentLvl.id) : String(parentLvl);
            }
        }
        return effectiveLevelId;
    }, [activeQuestionObj?.suggested_level_id, activeQuestionObj?.suggested_level_name, activeQuestionPaperId, levels, allMasterPapers, effectiveLevelId]);

    // Fetch master papers for workspace Level -> Paper dropdowns
    const { data: workspacePapers = [] } = useQuery({
        queryKey: ['workspace-papers', activeQuestionLevelId],
        queryFn: async () => {
            const url = activeQuestionLevelId
                ? `/master/papers/?level_id=${activeQuestionLevelId}&page_size=100`
                : '/master/papers/?page_size=200';
            const res = await api.get(url);
            return Array.isArray(res.data) ? res.data : (res.data.results || []);
        },
    });

    // Fetch master chapters for workspace dropdowns (scoped to active question's paper)
    const { data: workspaceChapters = [] } = useQuery({
        queryKey: ['workspace-chapters', activeQuestionPaperId, activeQuestionLevelId],
        queryFn: async () => {
            let url = '/master/chapters/?page_size=300';
            if (activeQuestionPaperId) {
                url = `/master/chapters/?paper_id=${activeQuestionPaperId}&page_size=300`;
            } else if (activeQuestionLevelId) {
                url = `/master/chapters/?level_id=${activeQuestionLevelId}&page_size=300`;
            }
            const res = await api.get(url);
            return Array.isArray(res.data) ? res.data : (res.data.results || []);
        },
    });

    const handleJumpToSubQuestion = (sIdx: number) => {
        setActiveSubQuestionIdx(sIdx);
        setSubQuestionViewMode('SINGLE');
        const el1 = document.getElementById(`subq_card_${sIdx}`);
        if (el1) {
            el1.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el1.classList.remove('ai-highlight-glow');
            void el1.offsetWidth;
            el1.classList.add('ai-highlight-glow');
            setTimeout(() => el1.classList.remove('ai-highlight-glow'), 2000);
        }
        const el2 = document.getElementById(`sol_subq_card_${sIdx}`);
        if (el2) {
            el2.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el2.classList.remove('ai-highlight-glow');
            void el2.offsetWidth;
            el2.classList.add('ai-highlight-glow');
            setTimeout(() => el2.classList.remove('ai-highlight-glow'), 2000);
        }
    };

    const showToast = (msg: string) => {
        setToastMessage(msg);
        setTimeout(() => setToastMessage(null), 4000);
    };

    // Auto-scroll the active question button in the strip into view
    useEffect(() => {
        if (!selectedQuestionId || !stripRef.current) return;
        const activeBtn = stripRef.current.querySelector('.ai-q-pill-btn.active') as HTMLElement;
        if (activeBtn) {
            activeBtn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
        }
    }, [selectedQuestionId]);

    // Automatically restore workspace when returning from manual question editor or via URL params
    useEffect(() => {
        const locState = (location.state as any) || {};
        const targetBatchId = locState.batchId || searchParams.get('batchId') || sessionStorage.getItem('ai_import_active_batch_id');
        const targetJobId = locState.jobId || searchParams.get('jobId') || sessionStorage.getItem('ai_import_active_job_id');
        const selectedQId = locState.selectedQuestionId || searchParams.get('questionId');
        const justSaved = locState.justSavedFromManual;
        const savedQNum = locState.savedQuestionNumber;

        if ((targetBatchId || targetJobId) && (viewMode !== 'workspace' || (targetBatchId && activeBatch?.id !== targetBatchId))) {
            const restoreWorkspace = async () => {
                try {
                    if (targetBatchId) {
                        const [res, payloadRes] = await Promise.all([
                            api.get(`/materials/import-batches/${targetBatchId}/`),
                            api.get(`/materials/import-batches/${targetBatchId}/payload/`).catch(() => ({ data: {} }))
                        ]);
                        const fullBatch = res.data;
                        let payload = payloadRes.data?.payload || fullBatch.batch_payload || fullBatch.extracted_payload || {};
                        if (!payload.sections && fullBatch.jobs && fullBatch.jobs.length > 0) {
                            try {
                                const jobDetail = (await api.get(`/materials/import-jobs/${fullBatch.jobs[0].id}/`)).data;
                                if (jobDetail?.extracted_payload?.sections) {
                                    payload = jobDetail.extracted_payload;
                                }
                            } catch {}
                        }
                        if (payload?.sections) {
                            payload = normalizePayloadTablesInPlace(payload).payload;
                            const restoredQs: any[] = [];
                            for (const sec of payload.sections) {
                                for (const q of sec?.questions || []) {
                                    if (!q) continue;
                                    if (!q.suggested_level_id && q.suggested_level_name) {
                                        const mLvl = findMasterLevelMatch(levels, q.suggested_level_name);
                                        if (mLvl?.id) q.suggested_level_id = mLvl.id;
                                    }
                                    if (!q.suggested_paper_id && q.suggested_paper_name) {
                                        const mPaper = findMasterPaperMatch(allMasterPapers, q.suggested_paper_name, q.suggested_level_id || null);
                                        if (mPaper?.id) {
                                            q.suggested_paper_id = mPaper.id;
                                            if (!q.suggested_level_id && mPaper.level) {
                                                q.suggested_level_id = typeof mPaper.level === 'object' ? mPaper.level.id : mPaper.level;
                                            }
                                        }
                                    }
                                    restoredQs.push(q);
                                }
                            }
                            if (payload?.source_format === 'EXCEL' && restoredQs.length > 0) {
                                const uniq = (arr: any[]) => Array.from(new Set(arr.map((v) => String(v || '').trim()).filter(Boolean)));
                                const lvlNames = uniq(restoredQs.map((q) => q.suggested_level_name));
                                const lvlIds = uniq(restoredQs.map((q) => q.suggested_level_id));
                                const pprIds = uniq(restoredQs.map((q) => q.suggested_paper_id));
                                if (lvlNames.length === 1 && !fullBatch.ca_level) fullBatch.ca_level = lvlNames[0];
                                if (lvlIds.length === 1 && !fullBatch.level) fullBatch.level = Number(lvlIds[0]);
                                if (pprIds.length === 1 && !fullBatch.paper) fullBatch.paper = Number(pprIds[0]);
                            }
                        }
                        fullBatch.batch_payload = payload;
                        fullBatch.extracted_payload = payload;
                        const isExcel = (
                            payload?.source_format === 'EXCEL' ||
                            fullBatch.name?.toLowerCase().includes('.xls') ||
                            fullBatch.name?.toLowerCase().includes('.csv') ||
                            fullBatch.name?.toLowerCase().includes('excel') ||
                            !fullBatch.documents?.length
                        );
                        setActiveBatch(fullBatch);
                        setActiveJob({
                            id: fullBatch.id,
                            status: fullBatch.status,
                            stage_label: fullBatch.stage_label || 'Verification Batch Ready',
                            progress_percent: fullBatch.progress_percent || 100,
                            ca_level: fullBatch.ca_level,
                            exam_session: fullBatch.exam_session,
                            exam_year: fullBatch.exam_year,
                            source: fullBatch.source,
                            question_pdf_filename: fullBatch.documents?.[0]?.filename || fullBatch.name || 'Batch Documents',
                            question_pdf_url: fullBatch.documents?.[0]?.file_url,
                            ai_provider: isExcel ? 'Excel Direct Parser (Lossless Tables)' : 'Google Gemini',
                            model_used: fullBatch.model_used || (isExcel ? 'Excel v3.2 Engine' : 'Gemini 3.0 Flash'),
                            total_input_tokens: fullBatch.total_input_tokens || 0,
                            total_output_tokens: fullBatch.total_output_tokens || 0,
                            estimated_cost_usd: fullBatch.estimated_cost_usd || 0,
                            processing_time_seconds: fullBatch.processing_time_seconds || 0,
                            extracted_payload: payload,
                            published_question_count: fullBatch.published_questions_count || 0,
                            created_at: fullBatch.created_at
                        });
                        setViewMode('workspace');
                        const firstQId = selectedQId || payload?.sections?.[0]?.questions?.[0]?.question_id;
                        if (firstQId) {
                            setSelectedQuestionId(firstQId);
                            setActiveSubQuestionIdx(0);
                        }
                        if (justSaved) {
                            showToast(`✓ Question ${savedQNum ? `Q${savedQNum}` : ''} saved & updated in batch! Ready to continue.`);
                        }
                    } else if (targetJobId) {
                        const res = await api.get(`/materials/import-jobs/${targetJobId}/`);
                        const job = res.data;
                        if (job?.extracted_payload?.sections) {
                            job.extracted_payload = normalizePayloadTablesInPlace(job.extracted_payload).payload;
                        }
                        setActiveJob(job);
                        setViewMode('workspace');
                        const firstQId = selectedQId || job?.extracted_payload?.sections?.[0]?.questions?.[0]?.question_id;
                        if (firstQId) {
                            setSelectedQuestionId(firstQId);
                            setActiveSubQuestionIdx(0);
                        }
                        if (justSaved) {
                            showToast(`✓ Question ${savedQNum ? `Q${savedQNum}` : ''} saved & updated in batch! Ready to continue.`);
                        }
                    }
                } catch (err) {
                    console.error("Failed to restore batch workspace:", err);
                }
            };
            restoreWorkspace();
        }
    }, [location.state, searchParams]);

    // Load past import jobs and batches on history view
    const loadHistory = async () => {
        setLoadingHistory(true);
        try {
            const [jobsResp, batchesResp] = await Promise.all([
                api.get('/materials/import-jobs/').catch(() => ({ data: [] })),
                api.get('/materials/import-batches/').catch(() => ({ data: [] }))
            ]);
            const jobs = Array.isArray(jobsResp.data) ? jobsResp.data : (jobsResp.data.results || []);
            const batches = Array.isArray(batchesResp.data) ? batchesResp.data : (batchesResp.data.results || []);
            setHistoryJobs(jobs);
            setHistoryBatches(batches);
        } catch (err) {
            console.error('Failed to load import history', err);
        } finally {
            setLoadingHistory(false);
        }
    };

    const [deletingHistoryId, setDeletingHistoryId] = useState<string | null>(null);

    const handleDeleteBatch = async (batchId: string, batchName?: string) => {
        const displayName = batchName || `Batch #${batchId.slice(0, 8)}`;
        if (!window.confirm(`Are you sure you want to delete "${displayName}"?\n\nThis will permanently delete this import batch, all uploaded documents, and unapproved draft questions.`)) {
            return;
        }
        setDeletingHistoryId(batchId);
        try {
            await api.delete(`/materials/import-batches/${batchId}/`);
            setHistoryBatches(prev => prev.filter(b => b.id !== batchId));
            if (activeBatch?.id === batchId) {
                setActiveBatch(null);
                setActiveJob(null);
                setViewMode('upload');
            }
            showToast('✓ Batch deleted successfully.');
        } catch (err: any) {
            console.error('Failed to delete batch:', err);
            showToast('Failed to delete batch: ' + (err.response?.data?.error || err.message));
        } finally {
            setDeletingHistoryId(null);
        }
    };

    const handleDeleteJob = async (jobId: string, jobFilename?: string) => {
        const displayName = jobFilename || `Job #${jobId.slice(0, 8)}`;
        if (!window.confirm(`Are you sure you want to delete "${displayName}"?\n\nThis will permanently delete this import job and its extracted draft questions.`)) {
            return;
        }
        setDeletingHistoryId(jobId);
        try {
            await api.delete(`/materials/import-jobs/${jobId}/`);
            setHistoryJobs(prev => prev.filter(j => j.id !== jobId));
            if (activeJob?.id === jobId) {
                setActiveJob(null);
                if (!activeBatch) {
                    setViewMode('upload');
                }
            }
            showToast('✓ Job deleted successfully.');
        } catch (err: any) {
            console.error('Failed to delete job:', err);
            showToast('Failed to delete job: ' + (err.response?.data?.error || err.message));
        } finally {
            setDeletingHistoryId(null);
        }
    };

    // Polling job status
    useEffect(() => {
        let interval: any = null;
        if (activeJob && (viewMode === 'processing' || activeJob.status === 'extracting' || activeJob.status === 'parsing_questions' || activeJob.status === 'parsing_answers' || activeJob.status === 'matching')) {
            interval = setInterval(async () => {
                try {
                    const resp = await api.get(`/materials/import-jobs/${activeJob.id}/`);
                    const updated = resp.data;
                    setActiveJob(updated);

                    if (updated.status === 'review_required' || updated.status === 'approved' || updated.status === 'published') {
                        setViewMode('workspace');
                        const targetType = updated.extracted_metadata?.target_question_type || targetQuestionType;
                        if (targetType === 'MCQ') setQTypeFilter('MCQ');
                        else if (targetType === 'DESCRIPTIVE') setQTypeFilter('DESCRIPTIVE');
                        else if (targetType === 'CASE_SCENARIO') setQTypeFilter('SCENARIO');

                        // Auto-select first question
                        const firstSec = updated.extracted_payload?.sections?.[0];
                        const firstQ = firstSec?.questions?.[0];
                        if (firstQ) {
                            setSelectedQuestionId(firstQ.question_id);
                        }
                    } else if (updated.status === 'failed') {
                        setViewMode('upload');
                        showToast(`Import Failed: ${updated.error_message || 'Unknown pipeline error'}`);
                    }
                } catch (err) {
                    console.error('Error polling import job status', err);
                }
            }, 2500);
        }
        return () => {
            if (interval) clearInterval(interval);
        };
    }, [activeJob?.id, activeJob?.status, viewMode]);

    // Polling activeBatch status
    useEffect(() => {
        let interval: any = null;
        if (activeBatch && (viewMode === 'processing' || activeBatch.status === 'uploaded' || activeBatch.status === 'processing')) {
            interval = setInterval(async () => {
                try {
                    const resp = await api.get(`/materials/import-batches/${activeBatch.id}/status/`);
                    const updated = resp.data;
                    setActiveBatch(prev => prev ? { ...prev, ...updated } : updated);
                    setActiveJob(prev => prev ? {
                        ...prev,
                        status: updated.status,
                        stage_label: updated.stage_label || prev.stage_label,
                        progress_percent: updated.progress_percent ?? prev.progress_percent
                    } : null);

                    if (updated.status === 'review_required' || updated.status === 'needs_review' || updated.status === 'approved' || updated.status === 'published' || updated.status === 'completed') {
                        // Fetch detailed batch and combined payload
                        const [detailResp, payloadResp] = await Promise.all([
                            api.get(`/materials/import-batches/${activeBatch.id}/`),
                            api.get(`/materials/import-batches/${activeBatch.id}/payload/`).catch(() => ({ data: {} }))
                        ]);
                        const fullBatch = detailResp.data;
                        let payload = payloadResp.data?.payload || payloadResp.data || {};
                        if (!payload.sections && fullBatch.jobs && fullBatch.jobs.length > 0) {
                            try {
                                const jobDetail = (await api.get(`/materials/import-jobs/${fullBatch.jobs[0].id}/`)).data;
                                if (jobDetail?.extracted_payload?.sections) {
                                    payload = jobDetail.extracted_payload;
                                }
                            } catch {}
                        }
                        fullBatch.extracted_payload = payload;
                        setActiveBatch(fullBatch);

                        // Also adapt to activeJob so editor controls work seamlessly
                        setActiveJob({
                            id: fullBatch.id,
                            status: fullBatch.status,
                            stage_label: fullBatch.stage_label,
                            progress_percent: fullBatch.progress_percent,
                            ca_level: fullBatch.ca_level,
                            exam_session: fullBatch.exam_session,
                            exam_year: fullBatch.exam_year,
                            source: fullBatch.source,
                            question_pdf_filename: fullBatch.documents?.[0]?.filename || 'Batch Documents',
                            question_pdf_url: fullBatch.documents?.[0]?.file_url,
                            ai_provider: 'Google Gemini',
                            model_used: fullBatch.model_used || 'Gemini 3.0 Flash',
                            total_input_tokens: fullBatch.total_input_tokens || 0,
                            total_output_tokens: fullBatch.total_output_tokens || 0,
                            estimated_cost_usd: fullBatch.estimated_cost_usd || 0,
                            processing_time_seconds: fullBatch.processing_time_seconds || 0,
                            extracted_payload: payload,
                            published_question_count: fullBatch.published_questions_count || 0,
                            created_at: fullBatch.created_at
                        });

                        setViewMode('workspace');
                        const batchTargetType = fullBatch.batch_payload?.target_question_type || targetQuestionType;
                        if (batchTargetType === 'MCQ') setQTypeFilter('MCQ');
                        else if (batchTargetType === 'DESCRIPTIVE') setQTypeFilter('DESCRIPTIVE');
                        else if (batchTargetType === 'CASE_SCENARIO') setQTypeFilter('SCENARIO');

                        const firstSec = payload?.sections?.[0];
                        const firstQ = firstSec?.questions?.[0];
                        if (firstQ) {
                            setSelectedQuestionId(firstQ.question_id);
                        }
                        if (fullBatch.documents && fullBatch.documents.length > 0) {
                            setSelectedDocId(fullBatch.documents[0].id);
                        }
                    } else if (updated.status === 'failed') {
                        setViewMode('upload');
                        showToast(`Batch Import Failed: ${updated.error_message || 'Unknown batch error'}`);
                    }
                } catch (err) {
                    console.error('Error polling batch status', err);
                }
            }, 2500);
        }
        return () => {
            if (interval) clearInterval(interval);
        };
    }, [activeBatch?.id, activeBatch?.status, viewMode]);

    // Sync page count if active document metadata exists
    useEffect(() => {
        if (activeDoc?.page_count) {
            setQpNumPages(activeDoc.page_count);
        }
    }, [activeDoc?.page_count]);

    // Submit Job
    const handleStartImport = async () => {
        if (!qpFile) {
            showToast('Please upload a Question Paper PDF to begin.');
            return;
        }
        setIsStarting(true);
        try {
            const formData = new FormData();
            formData.append('question_pdf', qpFile);
            if (ansFile) {
                formData.append('answer_pdf', ansFile);
            }
            formData.append('ca_level', caLevel);
            formData.append('exam_session', examSession);
            formData.append('exam_year', examYear);
            formData.append('source', source);
            if (icaiFilter.levelId && icaiFilter.levelId !== 'null' && icaiFilter.levelId !== 'undefined') formData.append('level_id', icaiFilter.levelId);
            if (icaiFilter.paperId && icaiFilter.paperId !== 'null' && icaiFilter.paperId !== 'undefined') formData.append('paper_id', icaiFilter.paperId);
            if (icaiFilter.chapterId && icaiFilter.chapterId !== 'null' && icaiFilter.chapterId !== 'undefined') formData.append('chapter_id', icaiFilter.chapterId);
            if (icaiFilter.topicId && icaiFilter.topicId !== 'null' && icaiFilter.topicId !== 'undefined') formData.append('topic_id', icaiFilter.topicId);
            formData.append('target_question_type', targetQuestionType);
            formData.append('auto_process', 'true');

            const resp = await api.post('/materials/import-jobs/', formData, {
                headers: { 'Content-Type': 'multipart/form-data' }
            });

            setActiveJob(resp.data);
            setViewMode('processing');
            showToast('AI Pipeline started! Analyzing Question Paper and Answer Sheet with Gemini...');
        } catch (err: any) {
            console.error('Failed to start import job', err);
            const errData = err.response?.data;
            const errMsg = (errData && typeof errData === 'object'
                ? (errData.error || errData.detail || errData.message || (Object.keys(errData).length > 0 ? `${Object.keys(errData)[0]}: ${Array.isArray(errData[Object.keys(errData)[0]]) ? errData[Object.keys(errData)[0]][0] : errData[Object.keys(errData)[0]]}` : null))
                : (typeof errData === 'string' ? errData : null))
                || err.message
                || 'Failed to initialize AI import job.';
            showToast(errMsg);
        } finally {
            setIsStarting(false);
        }
    };

    // Submit Batch Import (Multiple PDFs)
    const handleStartBatchImport = async () => {
        if (batchFiles.length === 0) {
            showToast('Please add at least one PDF document to the batch.');
            return;
        }
        setIsStarting(true);
        try {
            const formData = new FormData();
            batchFiles.forEach(bf => {
                formData.append('files', bf.file);
            });
            const typeMap: Record<string, string> = {};
            batchFiles.forEach(bf => {
                typeMap[bf.file.name] = bf.docType;
            });
            formData.append('file_types', JSON.stringify(typeMap));
            const selectedPaper = papers.find((p: any) => String(p.id) === icaiFilter.paperId);
            const paperNameStr = selectedPaper ? selectedPaper.name : '';
            const autoBatchName = [selectedQualification, caLevel, paperNameStr, `${examSession} ${examYear}`, source].filter(Boolean).join(' - ');
            formData.append('name', autoBatchName || `Batch ${source} - ${caLevel}`);
            formData.append('ca_level', caLevel);
            formData.append('exam_session', examSession);
            formData.append('exam_year', examYear);
            formData.append('source', source);
            if (icaiFilter.levelId) formData.append('level_id', icaiFilter.levelId);
            if (icaiFilter.paperId) formData.append('paper_id', icaiFilter.paperId);
            if (icaiFilter.chapterId) formData.append('chapter_id', icaiFilter.chapterId);
            if (icaiFilter.topicId) formData.append('topic_id', icaiFilter.topicId);
            formData.append('target_question_type', targetQuestionType);
            formData.append('auto_process', 'true');

            const resp = await api.post('/materials/import-batches/', formData, {
                headers: { 'Content-Type': 'multipart/form-data' }
            });

            const newBatch = resp.data;
            setActiveBatch(newBatch);
            const firstJob = (newBatch.jobs && newBatch.jobs.length > 0) ? newBatch.jobs[0] : null;
            setActiveJob(firstJob || {
                id: newBatch.id,
                status: newBatch.status || 'processing',
                stage_label: newBatch.stage_label || 'Extracting questions, options, tables, and matching solutions...',
                progress_percent: newBatch.progress_percent || 10,
                ca_level: newBatch.ca_level,
                exam_session: newBatch.exam_session,
                exam_year: newBatch.exam_year,
                source: newBatch.source,
                question_pdf_filename: newBatch.documents?.[0]?.filename || newBatch.name,
                question_pdf_url: newBatch.documents?.[0]?.file_url,
                ai_provider: 'Google Gemini',
                model_used: 'Gemini 3.0 Flash',
                created_at: newBatch.created_at
            });
            if (newBatch.documents && newBatch.documents.length > 0) {
                setSelectedDocId(newBatch.documents[0].id);
            }
            setViewMode('processing');
            showToast('🚀 Batch created! Gemini AI pipeline started processing all documents in parallel...');
        } catch (err: any) {
            console.error('Failed to create import batch', err);
            const errData = err.response?.data;
            const errMsg = (errData && typeof errData === 'object'
                ? (errData.error || errData.detail || errData.message || (Object.keys(errData).length > 0 ? `${Object.keys(errData)[0]}: ${Array.isArray(errData[Object.keys(errData)[0]]) ? errData[Object.keys(errData)[0]][0] : errData[Object.keys(errData)[0]]}` : null))
                : (typeof errData === 'string' ? errData : null))
                || err.message
                || 'Failed to initialize import batch.';
            showToast(errMsg);
        } finally {
            setIsStarting(false);
        }
    };

    // Direct Excel (.xlsx / .xls) or CSV (.csv) Import to Verification Workspace
    const handleUploadExcelToVerification = async () => {
        if (!excelFile) {
            showToast('Please select or drop an Excel (.xlsx / .csv) file first.');
            return;
        }
        setIsUploadingExcel(true);
        try {
            const formData = new FormData();
            formData.append('file', excelFile);
            formData.append('batch_name', `Excel Import: ${excelFile.name.replace(/\.[^/.]+$/, '')}`);
            if (overrideExcelClassification) {
                if (icaiFilter.levelId) formData.append('level_id', icaiFilter.levelId);
                if (icaiFilter.paperId) formData.append('paper_id', icaiFilter.paperId);
                if (icaiFilter.chapterId) formData.append('chapter_id', icaiFilter.chapterId);
                if (icaiFilter.topicId) formData.append('topic_id', icaiFilter.topicId);
                if (selectedQualification) formData.append('qualification', selectedQualification);
                if (caLevel) formData.append('ca_level', caLevel);
                if (examSession) formData.append('exam_session', examSession);
                if (examYear) formData.append('exam_year', examYear);
                if (excelSource.trim()) formData.append('source', excelSource.trim());
                formData.append('override_classification', 'true');
            }
            formData.append('target_question_type', targetQuestionType);

            const resp = await api.post('/materials/questions/import-excel-to-batch/', formData, {
                headers: { 'Content-Type': 'multipart/form-data' }
            });

            const resData = resp.data;
            const batchId = resData.batch_id;
            let tblCount = resData.tables_count ?? resData.table_count ?? 0;
            if (batchId && excelFile) {
                try {
                    const hydration = await hydrateBatchPayloadFromExcelFile(String(batchId), excelFile, {
                        overrideClassification: overrideExcelClassification,
                        levels,
                        papers: allMasterPapers,
                    });
                    if (hydration.totalTables > tblCount) {
                        tblCount = hydration.totalTables;
                    }
                } catch (hydrateErr) {
                    console.warn('Client-side multi-table hydration skipped:', hydrateErr);
                }
            }

            if (batchId) {
                // Fetch full batch details & payload
                const [detailResp, payloadResp] = await Promise.all([
                    api.get(`/materials/import-batches/${batchId}/`),
                    api.get(`/materials/import-batches/${batchId}/payload/`).catch(() => ({ data: {} }))
                ]);
                const fullBatch = detailResp.data;
                let payload = payloadResp.data?.payload || payloadResp.data || {};
                if (!payload.sections && fullBatch.jobs && fullBatch.jobs.length > 0) {
                    try {
                        const jobDetail = (await api.get(`/materials/import-jobs/${fullBatch.jobs[0].id}/`)).data;
                        if (jobDetail?.extracted_payload?.sections) {
                            payload = jobDetail.extracted_payload;
                        }
                    } catch {}
                }
                let shouldPersistClientPayload = false;
                if (excelFile && payload?.sections) {
                    try {
                        const parsedRows = await parseExcelOrCsvRowsClient(excelFile);
                        if (parsedRows.length > 0) {
                            const applied = applyParsedExcelTablesToPayload(payload, parsedRows, {
                                overrideClassification: overrideExcelClassification,
                                levels,
                                papers: allMasterPapers,
                            });
                            payload = applied.updatedPayload;
                            if (applied.hydratedCount > 0) shouldPersistClientPayload = true;
                            if (applied.totalTables > tblCount) {
                                tblCount = applied.totalTables;
                            }
                        }
                    } catch {
                        // Ignore client safeguard failure
                    }
                }
                if (payload?.sections) {
                    const normRes = normalizePayloadTablesInPlace(payload);
                    payload = normRes.payload;
                    if (normRes.modified) shouldPersistClientPayload = true;
                    const counted = countPayloadTables(payload);
                    if (counted > tblCount) tblCount = counted;
                }
                if (shouldPersistClientPayload) {
                    await api.put(`/materials/import-batches/${batchId}/payload/`, { payload }).catch(() => {});
                }

                // Sync batch/job metadata from parsed Excel questions so UI & publish never revert to CA Intermediate defaults
                if (!overrideExcelClassification && payload?.sections) {
                    const allQs: any[] = [];
                    for (const sec of payload.sections) {
                        for (const q of sec?.questions || []) {
                            if (q) allQs.push(q);
                        }
                    }
                    const uniqVals = (vals: any[]) => Array.from(new Set(vals.map((v) => String(v || '').trim()).filter(Boolean)));
                    const singleLvlNames = uniqVals(allQs.map((q) => q.suggested_level_name));
                    const singleLvlIds = uniqVals(allQs.map((q) => q.suggested_level_id));
                    const singlePaperIds = uniqVals(allQs.map((q) => q.suggested_paper_id));
                    const singleSources = uniqVals(allQs.map((q) => q.source));
                    const singleYears = uniqVals(allQs.map((q) => q.year));
                    const singleAttempts = uniqVals(allQs.map((q) => q.attempt));

                    const syncPatch: Record<string, any> = {};
                    if (singleLvlNames.length === 1) {
                        fullBatch.ca_level = singleLvlNames[0];
                        syncPatch.ca_level = singleLvlNames[0];
                    }
                    if (singleLvlIds.length === 1) {
                        const lvlNum = Number(singleLvlIds[0]);
                        if (!Number.isNaN(lvlNum)) {
                            fullBatch.level = lvlNum;
                            syncPatch.level = lvlNum;
                        }
                    }
                    if (singlePaperIds.length === 1) {
                        const pNum = Number(singlePaperIds[0]);
                        if (!Number.isNaN(pNum)) {
                            fullBatch.paper = pNum;
                            syncPatch.paper = pNum;
                        }
                    }
                    if (singleSources.length === 1) {
                        fullBatch.source = singleSources[0];
                        syncPatch.source = singleSources[0];
                    }
                    if (singleYears.length === 1) {
                        fullBatch.exam_year = singleYears[0];
                    }
                    if (singleAttempts.length === 1) {
                        fullBatch.exam_session = singleAttempts[0];
                    }
                    if (Object.keys(syncPatch).length > 0) {
                        api.patch(`/materials/import-batches/${batchId}/`, syncPatch).catch(() => {});
                        if (fullBatch.jobs?.[0]?.id) {
                            api.patch(`/materials/import-jobs/${fullBatch.jobs[0].id}/`, syncPatch).catch(() => {});
                        }
                    }
                }

                showToast(`✓ File imported! ${resData.total_questions || 0} questions (${tblCount} financial tables) loaded into verification workspace.`);
                fullBatch.batch_payload = payload;
                fullBatch.extracted_payload = payload;
                setActiveBatch(fullBatch);
                setActiveJob({
                    id: fullBatch.id,
                    status: fullBatch.status,
                    stage_label: fullBatch.stage_label || 'Verification Batch Ready',
                    progress_percent: 100,
                    ca_level: fullBatch.ca_level,
                    exam_session: fullBatch.exam_session,
                    exam_year: fullBatch.exam_year,
                    source: fullBatch.source,
                    question_pdf_filename: fullBatch.documents?.[0]?.filename || excelFile.name,
                    question_pdf_url: fullBatch.documents?.[0]?.file_url,
                    ai_provider: 'Excel Direct Parser (Lossless Tables)',
                    model_used: 'Excel v3.2 Engine',
                    total_input_tokens: 0,
                    total_output_tokens: 0,
                    estimated_cost_usd: 0,
                    processing_time_seconds: 0,
                    extracted_payload: payload,
                    published_question_count: 0,
                    created_at: fullBatch.created_at
                });
                if (payload.sections?.[0]?.questions?.[0]) {
                    setSelectedQuestionId(payload.sections[0].questions[0].question_id);
                }
                setViewMode('workspace');
            }
        } catch (err: any) {
            console.error('Failed to import Excel to verification workspace', err);
            const errData = err.response?.data;
            const errMsg = (errData && typeof errData === 'object'
                ? (errData.error || errData.detail || errData.message || 'Import error')
                : (typeof errData === 'string' ? errData : null))
                || err.message
                || 'Failed to import Excel file.';
            showToast(`Import Error: ${errMsg}`);
        } finally {
            setIsUploadingExcel(false);
        }
    };

    const handleDownloadExcelTemplate = async (templateType: 'master' | 'descriptive' | 'case_scenario' | 'mcq') => {
        try {
            const mappedType = templateType === 'master' ? 'all' : templateType;
            const response = await api.get(`/materials/questions/download-template/?type=${mappedType}`, {
                responseType: 'blob'
            });
            const blob = new Blob([response.data], {
                type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            });
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            const filenames: Record<string, string> = {
                master: 'QBank_Import_Format.xlsx',
                descriptive: 'QBank_Descriptive_Problem_Template.xlsx',
                case_scenario: 'QBank_Case_Scenario_Template.xlsx',
                mcq: 'QBank_MCQ_Template.xlsx'
            };
            a.download = filenames[templateType] || 'QBank_Template.xlsx';
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            document.body.removeChild(a);
            showToast(`✓ Downloaded template "${a.download}"`);
        } catch (err) {
            console.error('Failed to download template', err);
            showToast('Failed to download Excel template. Please try again.');
        }
    };

    // Quick add chapter to ICAI master data table
    const handleQuickAddChapter = async (proposedName: string) => {
        if (!proposedName) return;
        try {
            const paperId = currentQuestion?.suggested_paper_id || icaiFilter.paperId || 19;
            const code = proposedName.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10).toUpperCase();
            const resp = await api.post('/master/chapters/', {
                name: proposedName,
                paper: paperId,
                code: code || 'CHP',
                order: 99
            });
            const newChapter = resp.data;
            updateQuestionField('suggested_chapter_id', newChapter.id);
            updateQuestionField('suggested_chapter_name', newChapter.name);
            updateQuestionField('is_new_proposed_chapter', false);
            queryClient.invalidateQueries({ queryKey: ['workspace-chapters'] });
            showToast(`✓ Added "${newChapter.name}" to ICAI Master Data Chapters!`);
        } catch (err: any) {
            console.error('Failed to quick add chapter', err);
            showToast(err.response?.data?.name?.[0] || 'Failed to create chapter in master data.');
        }
    };

    // Open audit logs modal
    const handleOpenAuditLogs = async (batchId?: string, jobId?: string) => {
        const targetBatchId = batchId || activeBatch?.id;
        const targetJobId = jobId || activeJob?.id;
        if (!targetBatchId && !targetJobId) return;
        setLoadingAuditLogs(true);
        setShowAuditModal(true);
        try {
            const endpoint = targetBatchId
                ? `/materials/import-batches/${targetBatchId}/audit-logs/`
                : `/materials/import-jobs/${targetJobId}/audit-logs/`;
            const resp = await api.get(endpoint).catch(() => ({ data: [] }));
            setBatchAuditLogs(Array.isArray(resp.data) ? resp.data : []);
        } catch (err) {
            console.error('Failed to fetch audit logs', err);
        } finally {
            setLoadingAuditLogs(false);
        }
    };

    // Flatten all questions across sections
    const allQuestions = useMemo(() => {
        const payload = activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload;
        if (!payload?.sections || !Array.isArray(payload.sections)) return [];
        const list: any[] = [];

        const processSingleQ = (q: any, defaultSecName: string) => {
            if (!q || typeof q !== 'object') return;
            // Check if question itself mistakenly wraps sections
            if (q.sections && Array.isArray(q.sections)) {
                q.sections.forEach((innerSec: any) => {
                    (innerSec.questions || []).forEach((innerQ: any) => {
                        processSingleQ(innerQ, innerSec.section_name || innerSec.title || defaultSecName);
                    });
                });
                return;
            }

            // Skip empty placeholder question
            if (!q.question_text && (!q.subquestions || q.subquestions.length === 0) && !q.case_scenario_passage && !q.question_number) {
                return;
            }

            const qTables = normalizeTablesList(q.structured_table || q.table_data);
            const tableObj = qTables.length > 0 ? qTables : null;

            const scenTables = normalizeTablesList(q.scenario_table_data);
            const scenarioTableObj = scenTables.length > 0 ? scenTables : null;

            const ans = q.matched_answer || q.official_answer || {};
            const ansTables = normalizeTablesList(ans.structured_table || ans.answer_table_data || ans.solution_table);
            const ansTableObj = ansTables.length > 0 ? ansTables : null;

            const rawSubqs = q.subquestions || q.sub_questions || [];
            const subqs = rawSubqs.map((sq: any, sIdx: number) => {
                const sqTables = normalizeTablesList(sq.structured_table || sq.table_data);
                const sqTable = sqTables.length > 0 ? sqTables : null;
                const sqAns = sq.matched_answer || sq.official_answer || {};
                const sqAnsTables = normalizeTablesList(sqAns.structured_table || sqAns.answer_table_data);
                const sqAnsTable = sqAnsTables.length > 0 ? sqAnsTables : null;
                const sqOpts = (sq.options || []).map((opt: any, oIdx: number) => {
                    const label = opt.label || opt.option_key || String.fromCharCode(65 + oIdx);
                    const optText = opt.text ?? opt.option_text ?? '';
                    return {
                        ...opt,
                        label,
                        option_key: label,
                        text: optText,
                        option_text: optText,
                        is_correct: !!opt.is_correct,
                        order: opt.order ?? oIdx
                    };
                });
                const sqStatus = sq.matching_status || (sqAns.solution_text || sqAns.answer_text ? 'matched' : 'needs_review');
                const letterCode = String.fromCharCode(97 + sIdx);
                const defaultId = `${q.question_number || '1'}(${letterCode})`;
                return {
                    ...sq,
                    identifier: sq.identifier || defaultId,
                    original_question_number: sq.original_question_number || sq.identifier || defaultId,
                    sub_question_number: sq.sub_question_number || sq.identifier || defaultId,
                    structured_table: sqTable,
                    table_data: sqTable,
                    options: sqOpts,
                    is_approved: sq.is_approved !== undefined ? !!sq.is_approved : (sqStatus === 'matched'),
                    matching_status: sqStatus,
                    matched_answer: {
                        ...sqAns,
                        answer_text: sqAns.answer_text || sq.correct_answer || '',
                        solution_text: sqAns.solution_text || sqAns.answer_text || sq.correct_answer || '',
                        working_notes: sqAns.working_notes || '',
                        structured_table: sqAnsTable,
                        answer_table_data: sqAnsTable,
                        confidence_score: sqAns.confidence_score ?? (sqStatus === 'matched' ? 0.95 : 0.0),
                        matching_status: sqStatus
                    }
                };
            });

            // Normalize options to support both 'text' and 'option_text'
            const normalizedOpts = (q.options || []).map((opt: any, oIdx: number) => {
                const label = opt.label || opt.option_key || String.fromCharCode(65 + oIdx);
                const optText = opt.text ?? opt.option_text ?? '';
                return {
                    ...opt,
                    label,
                    option_key: label,
                    text: optText,
                    option_text: optText,
                    is_correct: !!opt.is_correct,
                    order: opt.order ?? oIdx
                };
            });

            // Clean up placeholder question_text if generic
            let cleanQText = (q.question_text || '').trim();
            const genericHeadings = [
                'descriptive questions', 'descriptive question', 'part ii - descriptive questions',
                'part ii – descriptive questions', 'part ii', 'subjective questions', 'accounting problem'
            ];
            const isGenericHeading = !cleanQText ||
                genericHeadings.some(h => cleanQText.toLowerCase().startsWith(h)) ||
                /^(descriptive questions?(\s*\d+)?|part\s*ii(\s*[-–]\s*descriptive questions?)?|subjective questions?)\b/i.test(cleanQText);
            if (isGenericHeading && subqs.length > 0) {
                const subSummaries = subqs
                    .map((sq: any) => {
                        const sqId = sq.identifier || sq.sub_question_number || '';
                        const sqT = (sq.question_text || '').trim().replace(/\s+/g, ' ');
                        return sqT ? `(${sqId}) ${sqT.slice(0, 75)}...` : '';
                    })
                    .filter(Boolean);
                if (subSummaries.length > 0) {
                    cleanQText = `Question ${q.question_number || '1'}: ` + subSummaries.join(' | ');
                }
            }

            // Consolidate subquestion solutions into parent solution if empty or generic
            let parentSolText = ans.solution_text || ans.answer_text || '';
            if ((!parentSolText || parentSolText.includes('See individual sub-question answers below')) && subqs.length > 0) {
                const parts = subqs
                    .map((sq: any) => {
                        const sqId = sq.identifier || sq.sub_question_number || '';
                        const sqAns = sq.matched_answer?.solution_text || sq.matched_answer?.answer_text || '';
                        const sqWn = sq.matched_answer?.working_notes || '';
                        if (!sqAns) return null;
                        let pStr = `【 Solution Part ${sqId} 】\n${sqAns}`;
                        if (sqWn) pStr += `\n\nWorking Notes (${sqId}):\n${sqWn}`;
                        return pStr;
                    })
                    .filter(Boolean);
                if (parts.length > 0) {
                    parentSolText = parts.join('\n\n' + ('─'.repeat(45)) + '\n\n');
                }
            }

            list.push({
                ...q,
                question_text: cleanQText || q.question_text || '',
                section_name: q.section_name || defaultSecName,
                case_scenario_passage: q.case_scenario_passage || '',
                options: normalizedOpts,
                scenario_table_data: scenarioTableObj,
                structured_table: tableObj,
                table_data: tableObj,
                subquestions: subqs,
                sub_questions: subqs,
                matched_answer: {
                    ...ans,
                    solution_text: parentSolText || ans.solution_text || '',
                    answer_text: parentSolText || ans.answer_text || '',
                    structured_table: ansTableObj,
                    answer_table_data: ansTableObj
                }
            });
        };

        payload.sections.forEach((sec: any) => {
            (sec.questions || []).forEach((q: any) => {
                processSingleQ(q, sec.section_name || sec.title || 'Section');
            });
        });
        return list;
    }, [activeJob?.extracted_payload, activeBatch?.extracted_payload, activeBatch?.batch_payload]);

    // Format analysis metrics and filter helpers
    interface QuestionNavItem {
        navId: string;
        questionId: string;
        subIdx: number;
        isSub: boolean;
        qNum: string;
        label: string;
        subIdentifier: string;
        badgeType: 'MCQ' | 'SCENARIO' | 'PROBLEM' | 'DESCRIPTIVE';
        marks: number;
        isApproved: boolean;
        isFlagged: boolean;
        parentQuestion: any;
        subQuestion: any | null;
    }

    const allNavItems = useMemo<QuestionNavItem[]>(() => {
        const items: QuestionNavItem[] = [];
        allQuestions.forEach((q) => {
            const isScenario = q.question_type === 'CASE_SCENARIO' || !!(q.case_scenario_passage && q.case_scenario_passage.trim());
            const isParentMcq = !isScenario && (q.question_type === 'MCQ' || ((q.options || []).length > 0));
            const subList = q.subquestions || q.sub_questions || [];

            if (subList.length > 0) {
                subList.forEach((sq: any, sIdx: number) => {
                    const sqId = sq.identifier || sq.sub_question_number || (isScenario ? `${q.question_number}.${sIdx + 1}` : `${q.question_number}(${String.fromCharCode(97 + sIdx)})`);
                    const isSqMcq = (sq.question_type === 'MCQ') || ((sq.options || []).length > 0);
                    const bType: 'MCQ' | 'SCENARIO' | 'PROBLEM' | 'DESCRIPTIVE' = isScenario ? 'SCENARIO' : (isSqMcq ? 'MCQ' : 'PROBLEM');
                    const sqMarks = sq.marks !== undefined && sq.marks !== null ? Number(sq.marks) : 2;
                    const isApproved = !!sq.is_approved;
                    const isFlagged = sq.matching_status === 'needs_review' || (sq.matched_answer?.review_flag && sq.matched_answer.review_flag !== 'MATCHED');

                    items.push({
                        navId: `${q.question_id}_sub_${sIdx}`,
                        questionId: q.question_id,
                        subIdx: sIdx,
                        isSub: true,
                        qNum: String(q.question_number || ''),
                        label: sqId,
                        subIdentifier: sqId,
                        badgeType: bType,
                        marks: sqMarks,
                        isApproved,
                        isFlagged,
                        parentQuestion: q,
                        subQuestion: sq
                    });
                });
            } else {
                const bType: 'MCQ' | 'SCENARIO' | 'PROBLEM' | 'DESCRIPTIVE' = isScenario ? 'SCENARIO' : (isParentMcq ? 'MCQ' : 'PROBLEM');
                const isApproved = !!q.is_approved;
                const isFlagged = q.matched_answer?.review_flag && q.matched_answer.review_flag !== 'MATCHED';

                items.push({
                    navId: q.question_id,
                    questionId: q.question_id,
                    subIdx: -1,
                    isSub: false,
                    qNum: String(q.question_number || ''),
                    label: `Q${q.question_number}`,
                    subIdentifier: '',
                    badgeType: bType,
                    marks: Number(q.marks) || 0,
                    isApproved,
                    isFlagged,
                    parentQuestion: q,
                    subQuestion: null
                });
            }
        });
        return items;
    }, [allQuestions]);

    const filteredNavItems = useMemo<QuestionNavItem[]>(() => {
        if (qTypeFilter === 'MCQ') {
            return allNavItems.filter(item => item.badgeType === 'MCQ');
        }
        if (qTypeFilter === 'SCENARIO') {
            return allNavItems.filter(item => item.badgeType === 'SCENARIO');
        }
        if (qTypeFilter === 'DESCRIPTIVE') {
            return allNavItems.filter(item => item.badgeType === 'PROBLEM' || item.badgeType === 'DESCRIPTIVE');
        }
        return allNavItems;
    }, [allNavItems, qTypeFilter]);

    // Format analysis metrics and filter helpers
    const mcqCount = useMemo(() => {
        return allNavItems.filter(item => item.badgeType === 'MCQ').length;
    }, [allNavItems]);

    const scenarioCount = useMemo(() => {
        return allNavItems.filter(item => item.badgeType === 'SCENARIO').length;
    }, [allNavItems]);

    const descriptiveCount = useMemo(() => {
        return allNavItems.filter(item => item.badgeType === 'PROBLEM' || item.badgeType === 'DESCRIPTIVE').length;
    }, [allNavItems]);

    const isExcelBatch = useMemo(() => {
        if (activeBatch) {
            const payload = activeBatch.extracted_payload || activeBatch.batch_payload;
            if (payload?.source_format === 'EXCEL') return true;
            const name = (activeBatch.name || '').toLowerCase();
            const docName = (activeBatch.documents?.[0]?.filename || '').toLowerCase();
            return name.includes('.xls') || name.includes('.csv') || name.includes('excel') || docName.includes('.xls') || docName.includes('.csv') || !activeBatch.documents?.length;
        }
        if (activeJob) {
            const payload = activeJob.extracted_payload;
            if (payload?.source_format === 'EXCEL') return true;
            const docName = (activeJob.question_pdf_filename || '').toLowerCase();
            return docName.includes('.xls') || docName.includes('.csv') || (activeJob.ai_provider || '').toLowerCase().includes('excel');
        }
        return false;
    }, [activeBatch, activeJob]);

    const missingTablesTotal = useMemo(() => {
        const countMissing = (text: any, rawTables: any, ...fallbackSources: any[]): number => {
            const str = String(text || '');
            if (!str) return 0;
            const matches = [...str.matchAll(/\[TABLE(?:[_-](\d+))?\]/gi)];
            if (matches.length === 0) return 0;
            const tbls = normalizeTablesList(rawTables);
            const fallbackLists = fallbackSources.map((s) => normalizeTablesList(s)).filter((l) => l.length > 0);
            let missing = 0;
            let seqIdx = 0;
            for (const m of matches) {
                const idx = m[1] ? parseInt(m[1], 10) - 1 : seqIdx++;
                if (!tbls[idx] && !fallbackLists.some((fb) => Boolean(fb[idx]))) {
                    missing += 1;
                }
            }
            return missing;
        };

        let missing = 0;
        for (const q of allQuestions) {
            const scenTables = q.scenario_table_data || q.structured_table || q.table_data;
            missing += countMissing(q.case_scenario_passage, q.scenario_table_data || q.structured_table || q.table_data);
            const subqs = q.subquestions || q.sub_questions || [];
            if (subqs.length > 0) {
                for (const sq of subqs) {
                    const sqTbls = sq.structured_table || sq.table_data;
                    missing += countMissing(sq.question_text || sq.sub_text, sqTbls, scenTables);
                    const sqMatched = sq.matched_answer || {};
                    const sqOfficial = sq.official_answer || {};
                    const sqAnsText = sqMatched.solution_text || sqMatched.answer_text || sqOfficial.solution_text || sqOfficial.answer_text;
                    const sqAnsTbls = sqMatched.structured_table || sqMatched.answer_table_data || sqMatched.table_data;
                    const sqOffTbls = sqOfficial.structured_table || sqOfficial.answer_table_data || sqOfficial.table_data;
                    missing += countMissing(sqAnsText, sqAnsTbls, sqOffTbls, sqTbls, scenTables);
                }
            } else {
                const qTbls = q.structured_table || q.table_data;
                missing += countMissing(q.question_text, qTbls, q.scenario_table_data);
                const qMatched = q.matched_answer || {};
                const qOfficial = q.official_answer || {};
                const qAnsText = qMatched.solution_text || qMatched.answer_text || qOfficial.solution_text || qOfficial.answer_text;
                const qAnsTbls = qMatched.structured_table || qMatched.answer_table_data || qMatched.table_data;
                const qOffTbls = qOfficial.structured_table || qOfficial.answer_table_data || qOfficial.table_data;
                missing += countMissing(qAnsText, qAnsTbls, qOffTbls, qTbls, q.scenario_table_data);
            }
        }
        return missing;
    }, [allQuestions]);

    const totalTablesCount = useMemo(() => {
        let count = 0;
        allQuestions.forEach(q => {
            const qTableCount = normalizeTablesList(q.table_data || q.structured_table).length;
            const scenTableCount = normalizeTablesList(q.scenario_table_data).length;
            count += qTableCount > 0 ? Math.max(qTableCount, scenTableCount) : scenTableCount;
            const ans = q.matched_answer || q.official_answer;
            count += normalizeTablesList(ans?.structured_table || ans?.answer_table_data || ans?.solution_table).length;
            const subList = q.subquestions || q.sub_questions || [];
            subList.forEach((sq: any) => {
                count += normalizeTablesList(sq.table_data || sq.structured_table).length;
                const sqAns = sq.matched_answer || sq.official_answer;
                count += normalizeTablesList(sqAns?.structured_table || sqAns?.answer_table_data).length;
            });
        });
        return count;
    }, [allQuestions]);

    const handleSetQTypeFilter = (filter: 'ALL' | 'MCQ' | 'SCENARIO' | 'DESCRIPTIVE') => {
        setQTypeFilter(filter);
        if (filter === 'ALL') return;
        const matches = allNavItems.filter(item => {
            if (filter === 'MCQ') return item.badgeType === 'MCQ';
            if (filter === 'SCENARIO') return item.badgeType === 'SCENARIO';
            if (filter === 'DESCRIPTIVE') return item.badgeType === 'PROBLEM' || item.badgeType === 'DESCRIPTIVE';
            return true;
        });
        if (matches.length > 0) {
            const currentMatch = matches.find(m => m.questionId === selectedQuestionId && (m.subIdx < 0 || m.subIdx === activeSubQuestionIdx));
            if (!currentMatch) {
                setSelectedQuestionId(matches[0].questionId);
                setActiveSubQuestionIdx(matches[0].subIdx >= 0 ? matches[0].subIdx : 0);
            }
        }
    };

    // Current active question
    const currentQuestion = useMemo(() => {
        if (!allQuestions.length) return null;
        return allQuestions.find(q => q.question_id === selectedQuestionId) || allQuestions[0];
    }, [allQuestions, selectedQuestionId]);

    // Current active sub-question
    const currentSubQuestion = useMemo(() => {
        if (!currentQuestion) return null;
        const subList = currentQuestion.subquestions || currentQuestion.sub_questions || [];
        if (!subList.length) return null;
        const safeIdx = Math.min(Math.max(0, activeSubQuestionIdx), subList.length - 1);
        return subList[safeIdx];
    }, [currentQuestion, activeSubQuestionIdx]);

    const currentSubIdentifier = useMemo(() => {
        if (!currentQuestion || !currentSubQuestion) return '';
        const subList = currentQuestion.subquestions || currentQuestion.sub_questions || [];
        const safeIdx = Math.min(Math.max(0, activeSubQuestionIdx), subList.length - 1);
        return currentSubQuestion.identifier || currentSubQuestion.sub_question_number || `${currentQuestion.question_number}(${String.fromCharCode(97 + safeIdx)})`;
    }, [currentQuestion, currentSubQuestion, activeSubQuestionIdx]);

    const allAnswersList = useMemo(() => {
        return (
            activeJob?.extracted_payload?.validation?.answers_list ||
            activeJob?.extracted_payload?.answers_list ||
            activeBatch?.batch_payload?.answers_list ||
            activeBatch?.batch_payload?.validation?.answers_list ||
            []
        );
    }, [activeJob?.extracted_payload, activeBatch?.batch_payload]);

    const navigateToNavItem = (item: QuestionNavItem) => {
        setSelectedQuestionId(item.questionId);
        setActiveSubQuestionIdx(item.subIdx >= 0 ? item.subIdx : 0);
        if (item.subIdx >= 0) {
            setSubQuestionViewMode('SINGLE');
        }
    };

    const isEditingSubTaxonomy = subQuestionViewMode === 'SINGLE' && !!currentSubQuestion;
    const activeTaxonomyChapterId = isEditingSubTaxonomy
        ? (currentSubQuestion?.suggested_chapter_id || currentQuestion?.suggested_chapter_id || null)
        : (currentQuestion?.suggested_chapter_id || null);
    const activeTaxonomyChapterName = isEditingSubTaxonomy
        ? (currentSubQuestion?.suggested_chapter_name || currentQuestion?.suggested_chapter_name || '')
        : (currentQuestion?.suggested_chapter_name || '');
    const activeTaxonomyTopicId = isEditingSubTaxonomy
        ? (currentSubQuestion?.suggested_topic_id || currentQuestion?.suggested_topic_id || null)
        : (currentQuestion?.suggested_topic_id || null);
    const activeTaxonomyTopicName = isEditingSubTaxonomy
        ? (currentSubQuestion?.suggested_topic_name || currentQuestion?.suggested_topic_name || '')
        : (currentQuestion?.suggested_topic_name || '');

    // Available chapters for the active question / paper
    const availableChapters = useMemo(() => {
        const pool = (workspaceChapters && workspaceChapters.length > 0) ? workspaceChapters : chapters;
        if (pool.length === 0) return [];
        const targetPaperId = activeQuestionPaperId || effectivePaperId;
        if (targetPaperId) {
            const matching = pool.filter((c: any) => String(c.paper) === String(targetPaperId) || String(c.paper_id) === String(targetPaperId));
            if (matching.length > 0) return matching;
        }
        if (activeTaxonomyChapterId) {
            const found = pool.find((c: any) => String(c.id) === String(activeTaxonomyChapterId));
            if (found && found.paper) {
                const samePaper = pool.filter((c: any) => String(c.paper) === String(found.paper));
                if (samePaper.length > 0) return samePaper;
            }
        }
        return pool;
    }, [workspaceChapters, chapters, activeQuestionPaperId, effectivePaperId, activeTaxonomyChapterId]);

    // Currently selected chapter object in master data
    const selectedChapterObj = useMemo(() => {
        if (!currentQuestion) return null;
        const pool = (workspaceChapters && workspaceChapters.length > 0) ? workspaceChapters : availableChapters;
        return pool.find((c: any) =>
            String(c.id) === String(activeTaxonomyChapterId) ||
            (activeTaxonomyChapterName && c.name?.toLowerCase() === activeTaxonomyChapterName?.toLowerCase())
        );
    }, [currentQuestion, activeTaxonomyChapterId, activeTaxonomyChapterName, workspaceChapters, availableChapters]);

    // Fetch topics specifically for this selected chapter if not preloaded
    const { data: directTopics = [] } = useQuery({
        queryKey: ['chapter-topics', selectedChapterObj?.id],
        queryFn: async () => {
            if (!selectedChapterObj?.id) return [];
            const res = await api.get(`/master/topics/?chapter_id=${selectedChapterObj.id}&page_size=100`);
            return Array.isArray(res.data) ? res.data : (res.data.results || []);
        },
        enabled: !!selectedChapterObj?.id,
    });

    // Derived topics for the selected chapter
    const currentChapterTopics = useMemo(() => {
        if (!selectedChapterObj) return [];
        if (selectedChapterObj.topics && selectedChapterObj.topics.length > 0) {
            return selectedChapterObj.topics;
        }
        return directTopics;
    }, [selectedChapterObj, directTopics]);

    // Update multiple fields on current active question simultaneously
    const updateQuestionMultipleFields = (fieldsObj: Record<string, any>) => {
        if (!currentQuestion) return;
        const targetPayload = activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload;
        if (!targetPayload) return;
        const payload = JSON.parse(JSON.stringify(targetPayload));
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    for (const [k, v] of Object.entries(fieldsObj)) {
                        q[k] = v;
                    }
                    break;
                }
            }
        }
        if (activeJob) {
            setActiveJob({ ...activeJob, extracted_payload: payload });
        }
        if (activeBatch) {
            setActiveBatch({ ...activeBatch, extracted_payload: payload, batch_payload: payload });
        }
    };

    // Update question in activeJob and activeBatch payload
    const updateQuestionField = (field: string, value: any) => {
        if (!currentQuestion) return;
        const targetPayload = activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload;
        if (!targetPayload) return;
        const payload = JSON.parse(JSON.stringify(targetPayload));
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    q[field] = value;
                    if (field === 'options') {
                        q.options = (value || []).map((o: any, idx: number) => {
                            const lbl = o.label || o.option_key || String.fromCharCode(65 + idx);
                            const txt = o.text ?? o.option_text ?? '';
                            return {
                                ...o,
                                label: lbl,
                                option_key: lbl,
                                text: txt,
                                option_text: txt,
                                is_correct: !!o.is_correct,
                                order: o.order ?? idx
                            };
                        });
                    }
                    if (field === 'structured_table') {
                        q.table_data = value;
                    }
                    if (field === 'table_data') {
                        q.structured_table = value;
                    }
                    if (field === 'matched_answer') {
                        q.official_answer = value;
                    }
                    break;
                }
            }
        }
        if (activeJob) {
            setActiveJob({ ...activeJob, extracted_payload: payload });
        }
        if (activeBatch) {
            setActiveBatch({ ...activeBatch, extracted_payload: payload, batch_payload: payload });
        }
    };

    // Derived stem and post-table requirements for current active question
    const { stem: stemText, post: postText, isInlineMode } = useMemo(() => {
        return getQuestionStemAndPost(currentQuestion);
    }, [currentQuestion?.question_text, currentQuestion?.post_table_text, currentQuestion?.structured_table, currentQuestion?.table_data]);

    const handleStemChange = (newStem: string) => {
        if (!isInlineMode && postText && !(currentQuestion?.post_table_text)) {
            updateQuestionMultipleFields({ question_text: newStem, post_table_text: postText });
        } else {
            updateQuestionField('question_text', newStem);
        }
    };

    const handlePostChange = (newPost: string) => {
        updateQuestionMultipleFields({ question_text: stemText, post_table_text: newPost });
    };

    const getWorkingPayload = () => {
        const raw = activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload;
        return raw ? JSON.parse(JSON.stringify(raw)) : null;
    };

    const commitWorkingPayload = (payload: any) => {
        if (activeJob) {
            setActiveJob(prev => prev ? { ...prev, extracted_payload: payload } : null);
        }
        if (activeBatch) {
            setActiveBatch(prev => prev ? { ...prev, extracted_payload: payload, batch_payload: payload } : null);
        }
    };

    // Update a field on a specific subquestion
    const updateSubQuestionField = (sqIdx: number, field: string, value: any) => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = q.subquestions || q.sub_questions || [];
                    if (subList[sqIdx]) {
                        subList[sqIdx][field] = value;
                        if (field === 'structured_table') {
                            subList[sqIdx].table_data = value;
                        }
                        if (field === 'table_data') {
                            subList[sqIdx].structured_table = value;
                        }
                    }
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Update multiple fields on a specific subquestion atomically
    const updateSubQuestionMultipleFields = (sqIdx: number, fieldsObj: Record<string, any>) => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = q.subquestions || q.sub_questions || [];
                    if (subList[sqIdx]) {
                        for (const [k, v] of Object.entries(fieldsObj)) {
                            subList[sqIdx][k] = v;
                            if (k === 'structured_table') subList[sqIdx].table_data = v;
                            if (k === 'table_data') subList[sqIdx].structured_table = v;
                        }
                    }
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Update multiple answer fields on a specific subquestion atomically
    const updateSubQuestionAnswerMultipleFields = (sqIdx: number, fieldsObj: Record<string, any>) => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = q.subquestions || q.sub_questions || [];
                    if (subList[sqIdx]) {
                        if (!subList[sqIdx].matched_answer) subList[sqIdx].matched_answer = {};
                        if (!subList[sqIdx].official_answer) subList[sqIdx].official_answer = {};
                        for (const [k, v] of Object.entries(fieldsObj)) {
                            subList[sqIdx].matched_answer[k] = v;
                            subList[sqIdx].official_answer[k] = v;
                            if (k === 'solution_text') {
                                subList[sqIdx].matched_answer.answer_text = v;
                                subList[sqIdx].official_answer.answer_text = v;
                                subList[sqIdx].correct_answer = v;
                            }
                            if (k === 'structured_table' || k === 'answer_table_data') {
                                subList[sqIdx].matched_answer.structured_table = v;
                                subList[sqIdx].matched_answer.answer_table_data = v;
                                subList[sqIdx].official_answer.structured_table = v;
                                subList[sqIdx].official_answer.answer_table_data = v;
                            }
                        }
                    }
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Update an option on a specific subquestion
    const updateSubQuestionOption = (sqIdx: number, oIdx: number, arg3: string, arg4?: any) => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const field = arg4 !== undefined ? arg3 : 'text';
        const value = arg4 !== undefined ? arg4 : arg3;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = q.subquestions || q.sub_questions || [];
                    if (subList[sqIdx] && subList[sqIdx].options && subList[sqIdx].options[oIdx]) {
                        subList[sqIdx].options[oIdx][field] = value;
                        if (field === 'text' || field === 'option_text') {
                            subList[sqIdx].options[oIdx].text = value;
                            subList[sqIdx].options[oIdx].option_text = value;
                        }
                    }
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Set correct option on a specific subquestion
    const updateSubQuestionCorrectOption = (sqIdx: number, oIdx: number) => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = q.subquestions || q.sub_questions || [];
                    if (subList[sqIdx] && subList[sqIdx].options) {
                        subList[sqIdx].options = subList[sqIdx].options.map((opt: any, idx: number) => ({
                            ...opt,
                            is_correct: idx === oIdx
                        }));
                        const corrOpt = subList[sqIdx].options[oIdx];
                        const corrKey = corrOpt.label || corrOpt.option_key || String.fromCharCode(65 + oIdx);
                        if (!subList[sqIdx].matched_answer) subList[sqIdx].matched_answer = {};
                        subList[sqIdx].matched_answer.correct_option = corrKey;
                        subList[sqIdx].matching_status = 'matched';
                    }
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Update answer field on a specific subquestion
    const updateSubQuestionAnswerField = (sqIdx: number, field: string, value: any) => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = q.subquestions || q.sub_questions || [];
                    if (subList[sqIdx]) {
                        if (!subList[sqIdx].matched_answer) subList[sqIdx].matched_answer = {};
                        if (!subList[sqIdx].official_answer) subList[sqIdx].official_answer = {};
                        subList[sqIdx].matched_answer[field] = value;
                        subList[sqIdx].official_answer[field] = value;
                        if (field === 'solution_text') {
                            subList[sqIdx].matched_answer.answer_text = value;
                            subList[sqIdx].official_answer.answer_text = value;
                            subList[sqIdx].correct_answer = value;
                        }
                        if (field === 'structured_table' || field === 'answer_table_data') {
                            subList[sqIdx].matched_answer.structured_table = value;
                            subList[sqIdx].matched_answer.answer_table_data = value;
                            subList[sqIdx].official_answer.structured_table = value;
                            subList[sqIdx].official_answer.answer_table_data = value;
                        }
                    }
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Toggle approval for a subquestion
    const handleToggleApproveSubQuestion = (sqIdx: number) => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = q.subquestions || q.sub_questions || [];
                    if (subList[sqIdx]) {
                        subList[sqIdx].is_approved = !subList[sqIdx].is_approved;
                        q.is_approved = subList.every((s: any) => s.is_approved);
                    }
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Delete a subquestion
    const handleDeleteSubQuestion = (sqIdx: number) => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = (q.subquestions || q.sub_questions || []).filter((_: any, idx: number) => idx !== sqIdx);
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Add a new subquestion
    const handleAddSubQuestion = () => {
        if ((!activeJob && !activeBatch) || !currentQuestion) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            for (const q of sec.questions || []) {
                if (q.question_id === currentQuestion.question_id) {
                    const subList = q.subquestions || q.sub_questions || [];
                    const letterCode = String.fromCharCode(97 + subList.length);
                    const newId = `${q.question_number}(${letterCode})`;
                    const newSub: any = {
                        identifier: newId,
                        original_question_number: q.question_number,
                        sub_question_number: newId,
                        question_type: currentQuestion.question_type === 'MCQ' ? 'MCQ' : (currentQuestion.question_type || 'NORMAL'),
                        question_text: '',
                        marks: Math.max(2, Math.floor((parseFloat(q.marks) || 14) / Math.max(2, subList.length + 1))),
                        options: currentQuestion.question_type === 'MCQ' ? [
                            { label: 'A', option_key: 'A', text: '', is_correct: true, order: 0 },
                            { label: 'B', option_key: 'B', text: '', is_correct: false, order: 1 },
                            { label: 'C', option_key: 'C', text: '', is_correct: false, order: 2 },
                            { label: 'D', option_key: 'D', text: '', is_correct: false, order: 3 },
                        ] : [],
                        is_approved: false,
                        matching_status: 'needs_review',
                        matched_answer: {
                            answer_text: '',
                            solution_text: '',
                            working_notes: '',
                            confidence_score: 0.0,
                            matching_status: 'needs_review'
                        }
                    };
                    subList.push(newSub);
                    q.subquestions = subList;
                    q.sub_questions = subList;
                    break;
                }
            }
        }
        commitWorkingPayload(payload);
    };

    // Format check helper for the 3 distinct question types
    const checkQuestionFormat = (q: any) => {
        if (!q) return { status: 'error', label: 'No Question', message: 'No question selected' };

        const qType = q.question_type || 'NORMAL';
        const isScenario = qType === 'CASE_SCENARIO' || !!(q.case_scenario_passage && q.case_scenario_passage.trim());
        const isMCQ = qType === 'MCQ';

        if (isScenario) {
            const hasPassage = !!(q.case_scenario_passage && q.case_scenario_passage.trim());
            const words = hasPassage ? q.case_scenario_passage.trim().split(/\s+/).length : 0;
            const subCount = (q.subquestions || []).length;
            if (!hasPassage) {
                return {
                    status: 'warning',
                    label: 'Format Notice: Empty Scenario Passage',
                    message: 'Case Scenario passage is empty. Enter or paste the narrative scenario above.'
                };
            }
            if (subCount > 0) {
                return {
                    status: 'valid',
                    label: 'Hierarchical Scenario Ready',
                    message: `Scenario passage is ready (${words} words) with ${subCount} linked sub-questions.`
                };
            }
            if (!q.question_text || !q.question_text.trim()) {
                return {
                    status: 'error',
                    label: 'Format Error: Missing Question Text',
                    message: 'Please provide the question prompt or add sub-questions to this scenario.'
                };
            }
            return {
                status: 'valid',
                label: 'Scenario Format Valid',
                message: `Scenario passage is ready (${words} words) with question stem.`
            };
        }

        if (isMCQ) {
            const opts = q.options || [];
            if (opts.length === 0) {
                return {
                    status: 'error',
                    label: 'Format Error: No MCQ Options',
                    message: 'No options found. Add options A, B, C, D or use "Split Options" button.'
                };
            }
            if (opts.length < 2) {
                return {
                    status: 'warning',
                    label: 'Format Notice: Fewer than 2 Options',
                    message: `Only ${opts.length} option present. CA MCQs require 4 options (A, B, C, D).`
                };
            }
            const emptyOpt = opts.find((o: any) => !(o.text || o.option_text || '').trim());
            if (emptyOpt) {
                return {
                    status: 'warning',
                    label: 'Format Notice: Blank Option Text',
                    message: `Option ${emptyOpt.label || emptyOpt.option_key} text is empty. Enter option text.`
                };
            }
            const correctCount = opts.filter((o: any) => !!o.is_correct).length;
            if (correctCount === 0) {
                return {
                    status: 'warning',
                    label: 'Format Notice: No Correct Option Marked',
                    message: 'Select the official correct option using the radio button.'
                };
            }
            const correctOpt = opts.find((o: any) => !!o.is_correct);
            return {
                status: 'valid',
                label: 'MCQ Format Valid',
                message: `${opts.length} Options filled • Option ${correctOpt?.label || correctOpt?.option_key} marked as official answer.`
            };
        }

        // Normal Theory / Practical Problem
        if (!q.question_text || !q.question_text.trim()) {
            return {
                status: 'error',
                label: 'Format Error: Empty Question Text',
                message: 'Question statement cannot be empty.'
            };
        }
        const subCount = (q.subquestions || []).length;
        const tblCount = normalizeTablesList(q.structured_table || q.table_data).length;
        return {
            status: 'valid',
            label: 'Theory Format Valid',
            message: `Descriptive Question • ${q.marks || 0} Marks${subCount > 0 ? ` • ${subCount} Subparts` : ''}${tblCount > 0 ? ` • ${tblCount} Accounting ${tblCount === 1 ? 'Table' : 'Tables'} attached` : ''}.`
        };
    };

    // Helper: Split MCQ Options from question_text if bunched together
    const splitOptionsFromQuestionText = () => {
        if (!currentQuestion) return;
        const text = currentQuestion.question_text || '';
        if (!text.trim()) return;

        // Regex for (A) / (a) / A. / A) patterns
        const regex = /(?:^|\s)(?:\(([A-Da-d])\)|([A-Da-d])[\.\)])\s*([\s\S]+?)(?=(?:\s*\([A-Da-d]\)|\s*[A-Da-d][\.\)]|$))/g;
        const matches: any[] = [];
        let match;
        while ((match = regex.exec(text)) !== null) {
            const label = (match[1] || match[2] || '').toUpperCase();
            const optContent = (match[3] || '').trim();
            if (label && optContent) {
                matches.push({ label, text: optContent });
            }
        }

        if (matches.length >= 2) {
            const firstIndex = text.search(/(?:\([A-Da-d]\)|[A-Da-d][\.\)])/);
            const cleanStem = firstIndex > 0 ? text.slice(0, firstIndex).trim() : text;

            const existingCorrect = (currentQuestion.options || []).find((o: any) => o.is_correct)?.label;

            const newOptions = matches.map((m, idx) => ({
                label: m.label,
                option_key: m.label,
                text: m.text,
                option_text: m.text,
                is_correct: existingCorrect === m.label,
                order: idx
            }));

            updateQuestionField('question_text', cleanStem);
            updateQuestionField('options', newOptions);
            showToast(`✓ Extracted ${matches.length} MCQ options from question statement!`);
        } else {
            showToast('No (A), (B), (C), (D) options detected in question text.');
        }
    };

    // Helper: Add Option to current MCQ
    const handleAddOption = () => {
        if (!currentQuestion) return;
        const opts = [...(currentQuestion.options || [])];
        const nextChar = String.fromCharCode(65 + opts.length);
        opts.push({
            label: nextChar,
            option_key: nextChar,
            text: '',
            option_text: '',
            is_correct: false,
            order: opts.length
        });
        updateQuestionField('options', opts);
    };

    // Helper: Remove Option from current MCQ
    const handleRemoveOption = (indexToRemove: number) => {
        if (!currentQuestion) return;
        let opts = [...(currentQuestion.options || [])];
        opts.splice(indexToRemove, 1);
        // Re-label
        opts = opts.map((o, idx) => {
            const lbl = String.fromCharCode(65 + idx);
            return {
                ...o,
                label: lbl,
                option_key: lbl,
                order: idx
            };
        });
        updateQuestionField('options', opts);
    };


    // Toggle Approval for Current Question
    const toggleApproveQuestion = () => {
        if (!currentQuestion) return;
        const nextApproved = !currentQuestion.is_approved;
        updateQuestionField('is_approved', nextApproved);
        showToast(nextApproved ? `Approved Question ${currentQuestion.question_number}` : `Marked Question ${currentQuestion.question_number} as Pending`);
    };

    // Approve All
    const handleApproveAll = async () => {
        if (!activeJob && !activeBatch) return;
        try {
            const payload = JSON.parse(JSON.stringify(activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload || {}));
            for (const sec of payload.sections || []) {
                for (const q of sec.questions || []) {
                    q.is_approved = true;
                    if (q.subquestions && Array.isArray(q.subquestions)) {
                        for (const sq of q.subquestions) {
                            sq.is_approved = true;
                        }
                    }
                }
            }
            if (activeBatch) {
                await api.put(`/materials/import-batches/${activeBatch.id}/payload/`, { payload });
                await api.post(`/materials/import-batches/${activeBatch.id}/approve/`, { approve_all: true });
            } else if (activeJob) {
                await api.put(`/materials/import-jobs/${activeJob.id}/payload/`, { payload });
                await api.post(`/materials/import-jobs/${activeJob.id}/approve/`, { approve_all: true });
            }
            if (activeJob) {
                setActiveJob(prev => prev ? { ...prev, extracted_payload: payload } : null);
            }
            if (activeBatch) {
                setActiveBatch(prev => prev ? { ...prev, extracted_payload: payload, batch_payload: payload } : null);
            }
            showToast('✓ All questions approved for publishing!');
        } catch (err: any) {
            showToast(err.response?.data?.error || 'Failed to approve questions.');
        }
    };

    const handleRepairMissingTablesFromFile = async (file?: File | null) => {
        if (!activeBatch && !activeJob) return;
        setIsRepairingTables(true);
        try {
            let targetFile = file || null;
            if (!targetFile && activeBatch?.documents?.[0]?.file_url) {
                try {
                    const docUrl = activeBatch.documents[0].file_url;
                    const docName = activeBatch.documents[0].filename || activeBatch.name || 'import.xlsx';
                    if (/\.(xlsx|xls|csv)$/i.test(docName)) {
                        const dlResp = await fetch(docUrl);
                        if (dlResp.ok) {
                            const blob = await dlResp.blob();
                            targetFile = new File([blob], docName);
                        }
                    }
                } catch {
                    // Fall back to user file picker
                }
            }

            if (!targetFile) {
                repairTablesInputRef.current?.click();
                return;
            }

            const currentPayload = getWorkingPayload();
            if (!currentPayload) {
                showToast('No workspace payload loaded to restore.');
                return;
            }

            const rows = await parseExcelOrCsvRowsClient(targetFile);
            if (!rows || rows.length === 0) {
                showToast('Could not read any question rows from the selected Excel/CSV file.');
                return;
            }

            const { updatedPayload, hydratedCount, totalTables } = applyParsedExcelTablesToPayload(currentPayload, rows, {
                preserveExisting: true,
                levels,
                papers: allMasterPapers,
            });
            commitWorkingPayload(updatedPayload);

            if (activeBatch) {
                await api.put(`/materials/import-batches/${activeBatch.id}/payload/`, { payload: updatedPayload });
            } else if (activeJob) {
                await api.put(`/materials/import-jobs/${activeJob.id}/payload/`, { payload: updatedPayload });
            }

            showToast(`✓ Restored ${totalTables} tables across ${hydratedCount} item(s) and saved!`);
        } catch (err: any) {
            console.error('Table restore failed:', err);
            showToast(err?.message || 'Failed to restore missing tables from Excel file.');
        } finally {
            setIsRepairingTables(false);
        }
    };

    // Save Draft Payload
    const handleSaveDraft = async () => {
        if (!activeJob && !activeBatch) return;
        setIsSavingDraft(true);
        try {
            const payloadToSave = activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload;
            if (activeBatch) {
                await api.put(`/materials/import-batches/${activeBatch.id}/payload/`, {
                    payload: payloadToSave
                });
            }
            if (activeJob && activeJob.id !== activeBatch?.id) {
                try {
                    await api.put(`/materials/import-jobs/${activeJob.id}/payload/`, {
                        payload: payloadToSave
                    });
                } catch {}
            }
            showToast('Draft changes saved successfully to server.');
        } catch (err: any) {
            showToast(err.response?.data?.error || 'Failed to save draft changes.');
        } finally {
            setIsSavingDraft(false);
        }
    };

    // Publish batch/job while ensuring each question's Excel/workspace SOURCE is preserved in DB
    const publishPayloadWithSourcePreservation = async (
        payloadToSave: any,
        approvedOnly: boolean
    ): Promise<{ publishedCount: number; updatedRecord: any }> => {
        const targetQuestions: any[] = [];
        for (const sec of payloadToSave?.sections || []) {
            for (const q of sec?.questions || []) {
                if (!approvedOnly || q?.is_approved) {
                    targetQuestions.push(q);
                }
            }
        }

        // Ensure each question's Excel/edited level & paper names map to master IDs before saving/publishing
        for (const q of targetQuestions) {
            if (!q?.suggested_level_id && q?.suggested_level_name) {
                const matchedLvl = findMasterLevelMatch(levels, q.suggested_level_name);
                if (matchedLvl?.id) {
                    q.suggested_level_id = matchedLvl.id;
                }
            }
            if (!q?.suggested_paper_id && q?.suggested_paper_name) {
                const matchedPaper = findMasterPaperMatch(
                    allMasterPapers,
                    q.suggested_paper_name,
                    q.suggested_level_id || null
                );
                if (matchedPaper?.id) {
                    q.suggested_paper_id = matchedPaper.id;
                    if (!q.suggested_level_id && matchedPaper.level) {
                        const pLvl = typeof matchedPaper.level === 'object' ? matchedPaper.level.id : matchedPaper.level;
                        if (pLvl) q.suggested_level_id = pLvl;
                    }
                }
            }
        }

        const getDesiredSource = (q: any): string =>
            String(q?.source || activeBatch?.source || activeJob?.source || '').trim();

        const distinctSources = Array.from(
            new Set(targetQuestions.map(getDesiredSource).filter(Boolean))
        );
        const distinctLevelIds = Array.from(
            new Set(targetQuestions.map((q: any) => q?.suggested_level_id).filter(Boolean).map(Number).filter((n) => !Number.isNaN(n)))
        );
        const distinctLevelNames = Array.from(
            new Set(targetQuestions.map((q: any) => String(q?.suggested_level_name || '').trim()).filter(Boolean))
        );
        const distinctPaperIds = Array.from(
            new Set(targetQuestions.map((q: any) => q?.suggested_paper_id).filter(Boolean).map(Number).filter((n) => !Number.isNaN(n)))
        );

        const batchJobs = activeBatch?.jobs || [];
        const primaryJobId =
            batchJobs[0]?.id ||
            (activeJob?.id && activeJob.id !== activeBatch?.id ? activeJob.id : undefined);

        if (distinctSources.length === 1) {
            const singleSource = distinctSources[0];
            for (const j of batchJobs) {
                if (j?.id && j.source !== singleSource) {
                    await api.patch(`/materials/import-jobs/${j.id}/`, { source: singleSource }).catch(() => {});
                }
            }
            if (batchJobs.length === 0 && primaryJobId) {
                await api.patch(`/materials/import-jobs/${primaryJobId}/`, { source: singleSource }).catch(() => {});
            }
            if (activeBatch?.id && activeBatch.source !== singleSource) {
                await api.patch(`/materials/import-batches/${activeBatch.id}/`, { source: singleSource }).catch(() => {});
            }
        }

        const metaPatch: Record<string, any> = {};
        if (distinctLevelIds.length === 1) metaPatch.level = distinctLevelIds[0];
        if (distinctLevelNames.length === 1) metaPatch.ca_level = distinctLevelNames[0];
        if (distinctPaperIds.length === 1) metaPatch.paper = distinctPaperIds[0];
        if (Object.keys(metaPatch).length > 0) {
            for (const j of batchJobs) {
                if (j?.id) {
                    await api.patch(`/materials/import-jobs/${j.id}/`, metaPatch).catch(() => {});
                }
            }
            if (batchJobs.length === 0 && primaryJobId) {
                await api.patch(`/materials/import-jobs/${primaryJobId}/`, metaPatch).catch(() => {});
            }
            if (activeBatch?.id) {
                await api.patch(`/materials/import-batches/${activeBatch.id}/`, metaPatch).catch(() => {});
            }
        }

        const publishStartedMs = Date.now();
        let initialCount = targetQuestions.length;

        if (activeBatch) {
            await api.put(`/materials/import-batches/${activeBatch.id}/payload/`, { payload: payloadToSave });
            if (!approvedOnly) {
                await api.post(`/materials/import-batches/${activeBatch.id}/approve/`, { approve_all: true });
            }
            const resp = await api.post(`/materials/import-batches/${activeBatch.id}/publish/`, {
                approved_only: approvedOnly,
            });
            initialCount = resp.data?.published_count || targetQuestions.length;
        } else if (activeJob) {
            await api.put(`/materials/import-jobs/${activeJob.id}/payload/`, { payload: payloadToSave });
            if (!approvedOnly) {
                await api.post(`/materials/import-jobs/${activeJob.id}/approve/`, { approve_all: true });
            }
            const resp = await api.post(`/materials/import-jobs/${activeJob.id}/publish/`, {
                approved_only: approvedOnly,
            });
            initialCount = resp.data?.published_count || targetQuestions.length;
        }

        const publishTargetId = activeBatch?.id || activeJob?.id;
        const jobIdForFix = primaryJobId || activeJob?.id;
        if (publishTargetId && jobIdForFix && targetQuestions.length > 0 && distinctSources.length > 0) {
            try {
                const logsPath = activeBatch
                    ? `/materials/import-batches/${activeBatch.id}/audit-logs/`
                    : `/materials/import-jobs/${activeJob!.id}/audit-logs/`;
                const logsResp = await api.get(logsPath);
                const allLogs: any[] = Array.isArray(logsResp.data) ? logsResp.data : (logsResp.data?.results || []);
                const recentPublishLogs = allLogs
                    .filter((l) => {
                        if (l?.action !== 'PUBLISH_QUESTION' || !l?.details?.published_id) return false;
                        const ts = l.created_at ? new Date(l.created_at).getTime() : publishStartedMs;
                        return ts >= publishStartedMs - 15000;
                    })
                    .slice(0, targetQuestions.length)
                    .reverse();

                const matchedPairs: Array<{ q: any; desiredSource: string; publishedId: number; wasCreated: boolean }> = [];
                if (recentPublishLogs.length === targetQuestions.length) {
                    for (let i = 0; i < targetQuestions.length; i++) {
                        const q = targetQuestions[i];
                        const log = recentPublishLogs[i];
                        const desired = getDesiredSource(q);
                        if (desired && log?.details?.published_id) {
                            matchedPairs.push({
                                q,
                                desiredSource: desired,
                                publishedId: log.details.published_id,
                                wasCreated: Boolean(log.details?.created),
                            });
                        }
                    }
                } else {
                    const logQueueByRef = new Map<string, any[]>();
                    for (const log of recentPublishLogs) {
                        const ref = String(log.question_reference || '').trim().toUpperCase();
                        if (!logQueueByRef.has(ref)) logQueueByRef.set(ref, []);
                        logQueueByRef.get(ref)!.push(log);
                    }
                    for (const q of targetQuestions) {
                        const qNum = String(q?.question_number || '').trim() || '1';
                        const queue = logQueueByRef.get(`Q${qNum}`.toUpperCase());
                        const log = queue?.shift();
                        const desired = getDesiredSource(q);
                        if (desired && log?.details?.published_id) {
                            matchedPairs.push({
                                q,
                                desiredSource: desired,
                                publishedId: log.details.published_id,
                                wasCreated: Boolean(log.details?.created),
                            });
                        }
                    }
                }

                if (matchedPairs.length > 0) {
                    const batchFallback = String(activeBatch?.source || activeJob?.source || '').trim();
                    const probe = matchedPairs.find((p) => p.desiredSource !== batchFallback) || matchedPairs[0];
                    const probeResp = await api.get(`/materials/subjective-questions/${probe.publishedId}/`);
                    const actualServerSource = String(probeResp.data?.source || '').trim();

                    if (actualServerSource !== probe.desiredSource) {
                        const mismatchedBySource = new Map<string, typeof matchedPairs>();
                        for (const p of matchedPairs) {
                            let curSrc = actualServerSource;
                            if (distinctSources.length === 1 || p.desiredSource !== actualServerSource) {
                                if (p.publishedId !== probe.publishedId && distinctSources.length > 1) {
                                    try {
                                        const checkR = await api.get(`/materials/subjective-questions/${p.publishedId}/`);
                                        curSrc = String(checkR.data?.source || '').trim();
                                    } catch {
                                        curSrc = actualServerSource;
                                    }
                                }
                                if (curSrc !== p.desiredSource) {
                                    if (!mismatchedBySource.has(p.desiredSource)) mismatchedBySource.set(p.desiredSource, []);
                                    mismatchedBySource.get(p.desiredSource)!.push(p);
                                }
                            }
                        }

                        if (mismatchedBySource.size > 0) {
                            for (const [grpSource, grpPairs] of mismatchedBySource.entries()) {
                                const qIdsInGroup = new Set(grpPairs.map((p) => p.q.question_id));
                                for (const p of grpPairs) {
                                    if (p.wasCreated) {
                                        await api.delete(`/materials/subjective-questions/${p.publishedId}/`).catch(() => {});
                                    }
                                }
                                const groupPayload = JSON.parse(JSON.stringify(payloadToSave));
                                for (const sec of groupPayload.sections || []) {
                                    for (const q of sec.questions || []) {
                                        const match = qIdsInGroup.has(q.question_id);
                                        q.is_approved = match;
                                        if (Array.isArray(q.subquestions)) {
                                            for (const sq of q.subquestions) sq.is_approved = match;
                                        }
                                    }
                                }
                                await api.patch(`/materials/import-jobs/${jobIdForFix}/`, { source: grpSource });
                                await api.put(`/materials/import-jobs/${jobIdForFix}/payload/`, { payload: groupPayload });
                                await api.post(`/materials/import-jobs/${jobIdForFix}/publish/`, { approved_only: true });
                            }

                            if (activeBatch) {
                                await api.put(`/materials/import-batches/${activeBatch.id}/payload/`, { payload: payloadToSave });
                                await api.patch(`/materials/import-batches/${activeBatch.id}/`, {
                                    status: 'published',
                                    published_questions_count: initialCount,
                                    source: distinctSources[0],
                                }).catch(() => {});
                            }
                            await api.patch(`/materials/import-jobs/${jobIdForFix}/`, {
                                status: 'published',
                                published_question_count: initialCount,
                                source: distinctSources[0],
                            }).catch(() => {});
                        }
                    }
                }
            } catch (syncErr) {
                console.warn('Post-publish source verification skipped:', syncErr);
            }
        }

        const updatedRecord = activeBatch
            ? (await api.get(`/materials/import-batches/${activeBatch.id}/`)).data
            : (await api.get(`/materials/import-jobs/${activeJob!.id}/`)).data;

        return { publishedCount: initialCount, updatedRecord };
    };

    // One-Click: Approve & Publish All Questions
    const handlePublishAll = async () => {
        if (!activeBatch && !activeJob) return;
        if (!window.confirm(`Are you sure you want to approve and publish all ${allQuestions.length} questions to the live Question Bank?`)) {
            return;
        }

        setIsPublishing(true);
        try {
            // 1. Mark all questions approved locally
            const payloadToSave = JSON.parse(JSON.stringify(activeJob?.extracted_payload || activeBatch?.extracted_payload || activeBatch?.batch_payload || {}));
            for (const sec of payloadToSave.sections || []) {
                for (const q of sec.questions || []) {
                    q.is_approved = true;
                    if (q.subquestions && Array.isArray(q.subquestions)) {
                        for (const sq of q.subquestions) {
                            sq.is_approved = true;
                        }
                    }
                }
            }

            // 2. Persist draft changes & trigger publish preserving per-question Excel SOURCE
            const { publishedCount, updatedRecord } = await publishPayloadWithSourcePreservation(payloadToSave, false);
            showToast(`🎉 ${publishedCount} questions successfully published to Question Bank!`);

            if (activeBatch) {
                setActiveBatch(updatedRecord);
            } else if (activeJob) {
                setActiveJob(updatedRecord);
            }

            // 3. Update local state
            if (activeJob) {
                setActiveJob(prev => prev ? { ...prev, extracted_payload: payloadToSave } : null);
            }
            if (activeBatch) {
                setActiveBatch(prev => prev ? { ...prev, extracted_payload: payloadToSave, batch_payload: payloadToSave } : null);
            }

            // 4. Redirect cleanly to Question Bank
            setTimeout(() => navigate('/admin/questions'), 1500);
        } catch (err: any) {
            console.error('Publish error:', err);
            const errData = err.response?.data;
            const errMsg = (errData && typeof errData === 'object'
                ? (errData.error || errData.message || 'Publishing failed.')
                : (typeof errData === 'string' ? errData : null))
                || err.message
                || 'Publishing failed.';
            showToast(`Publish Error: ${errMsg}`);
        } finally {
            setIsPublishing(false);
        }
    };

    // Publish to Live Database
    const handlePublish = async () => {
        if (!activeBatch && !activeJob) return;
        const approvedQuestions = allQuestions.filter(q => q.is_approved);
        const approvedCount = approvedQuestions.length;
        if (approvedCount === 0) {
            if (window.confirm(`No questions are individually marked as approved yet. Would you like to approve and publish all ${allQuestions.length} questions to the Question Bank?`)) {
                return handlePublishAll();
            }
            return;
        }

        // Validate approved questions structure and relationships
        for (const q of approvedQuestions) {
            const isScenario = q.question_type === 'CASE_SCENARIO' || !!(q.case_scenario_passage && q.case_scenario_passage.trim());
            if (isScenario) {
                if (!q.case_scenario_passage || !q.case_scenario_passage.trim()) {
                    showToast(`Validation Warning: Question ${q.question_number} is a Case Scenario but has an empty scenario passage.`);
                    return;
                }
                const subqs = q.subquestions || [];
                for (const sq of subqs) {
                    if (!sq.question_text || !sq.question_text.trim()) {
                        showToast(`Validation Error: Sub-question ${sq.identifier} under Question ${q.question_number} has empty question text.`);
                        return;
                    }
                    if (sq.question_type === 'MCQ' && (!sq.options || sq.options.length < 2)) {
                        showToast(`Validation Error: MCQ Sub-question ${sq.identifier} requires at least 2 options.`);
                        return;
                    }
                }
            } else {
                if (!q.question_text || !q.question_text.trim()) {
                    showToast(`Validation Error: Question ${q.question_number} has empty question text.`);
                    return;
                }
            }
        }

        if (!confirm(`Are you sure you want to publish ${approvedCount} verified questions to the live question bank?`)) {
            return;
        }

        setIsPublishing(true);
        try {
            const payloadToSave = getWorkingPayload() || {};
            const { publishedCount, updatedRecord } = await publishPayloadWithSourcePreservation(payloadToSave, true);
            showToast(`🎉 ${publishedCount || approvedCount} questions successfully published to Question Bank!`);
            if (activeBatch) {
                setActiveBatch(updatedRecord);
            } else if (activeJob) {
                setActiveJob(updatedRecord);
            }
            setTimeout(() => navigate('/admin/questions'), 1500);
        } catch (err: any) {
            console.error('Publish error:', err);
            showToast(err.response?.data?.error || 'Publishing failed. Please check validation errors.');
        } finally {
            setIsPublishing(false);
        }
    };

    // Delete question from draft
    const handleDeleteQuestion = (qId: string) => {
        if ((!activeJob && !activeBatch) || !confirm("Remove this question from the draft?")) return;
        const payload = getWorkingPayload();
        if (!payload) return;
        for (const sec of payload.sections || []) {
            sec.questions = (sec.questions || []).filter((q: any) => q.question_id !== qId);
        }
        commitWorkingPayload(payload);
        const remaining = payload.sections?.flatMap((s: any) => s.questions || []) || [];
        if (remaining.length > 0) {
            setSelectedQuestionId(remaining[0].question_id);
        }
        showToast('Question removed.');
    };

    // Handle Manual Match Overrides
    const handleOverrideMatch = (answerQNum: string, targetSqIdx?: number) => {
        if (!currentQuestion) return;
        const found = allAnswersList.find((a: any) => {
            const subId = a.sub_identifier || '';
            const key = subId ? `${a.question_number}${subId}` : String(a.question_number || '');
            return key === answerQNum || String(a.question_number || '') === answerQNum;
        });

        const newAns = {
            answer_id: found ? found.answer_id : '',
            answer_question_number: answerQNum,
            confidence_score: 1.0,
            review_flag: found ? 'MANUAL_MATCH' : 'UNMATCHED',
            solution_text: found ? found.solution_text || found.answer_text || '' : '',
            working_notes: found ? (Array.isArray(found.working_notes) ? found.working_notes.join('\n') : found.working_notes || '') : '',
            structured_table: found ? (found.structured_table || found.answer_table_data || null) : null,
            ai_explanation: currentQuestion.matched_answer?.ai_explanation || ''
        };

        const effSqIdx = targetSqIdx !== undefined ? targetSqIdx : (activeSubQuestionIdx >= 0 && (currentQuestion.subquestions || []).length > 0 ? activeSubQuestionIdx : -1);

        if (effSqIdx >= 0) {
            updateSubQuestionAnswerField(effSqIdx, 'solution_text', newAns.solution_text);
            updateSubQuestionAnswerField(effSqIdx, 'working_notes', newAns.working_notes);
            updateSubQuestionAnswerField(effSqIdx, 'structured_table', newAns.structured_table);
            updateSubQuestionAnswerField(effSqIdx, 'confidence_score', 1.0);
            updateSubQuestionAnswerField(effSqIdx, 'matching_status', 'matched');
            updateSubQuestionAnswerField(effSqIdx, 'answer_question_number', answerQNum);
        } else {
            updateQuestionField('matched_answer', newAns);
        }
        showToast(`Matched to Answer ${answerQNum}`);
    };

    return (
        <div className="ai-import-container">
            {/* Toast notification */}
            {toastMessage && (
                <div style={{
                    position: 'fixed', top: '1.5rem', right: '1.5rem', zIndex: 99999,
                    background: '#0f172a', color: '#ffffff', border: '1px solid #334155',
                    borderRadius: '12px', padding: '1rem 1.5rem', boxShadow: '0 10px 30px rgba(0,0,0,0.3)',
                    display: 'flex', alignItems: 'center', gap: '0.75rem', maxWidth: '420px',
                    animation: 'fadeIn 0.2s ease-out'
                }}>
                    <Sparkles size={20} color="#818cf8" />
                    <span style={{ fontSize: '0.9rem', fontWeight: 600 }}>{toastMessage}</span>
                    <button onClick={() => setToastMessage(null)} style={{ marginLeft: 'auto', background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
                </div>
            )}

            {/* Top Navigation Header */}
            <div className="ai-import-header">
                <div className="ai-header-left">
                    <div className="ai-title-badge">
                        <Sparkles size={14} />
                        <span>Google Gemini Multimodal AI Pipeline</span>
                    </div>
                    <h1 className="ai-title">AI Question Paper & Answer Sheet Importer</h1>
                    <p className="ai-subtitle">
                        End-to-end automated parsing, financial ledger table extraction, and multi-signal solution matching for CA Foundation, Inter & Final.
                    </p>
                </div>

                <div className="ai-header-actions">
                    <div className="ai-model-pill" title="Configured via GEMINI_MODEL and GEMINI_FALLBACK_MODEL environment variables">
                        <div className="ai-pill-dot" />
                        <span>Gemini 3.0 Flash (Fallback: 3.8 Flash)</span>
                    </div>

                    {viewMode !== 'upload' && (
                        <button
                            className="ai-btn-secondary"
                            onClick={() => setViewMode('upload')}
                        >
                            <Upload size={16} />
                            <span>Upload New PDF</span>
                        </button>
                    )}

                    {activeJob && viewMode !== 'workspace' && (
                        <button
                            className="ai-btn-secondary"
                            onClick={() => setViewMode('workspace')}
                        >
                            <Eye size={16} />
                            <span>Review Workspace</span>
                        </button>
                    )}

                    <button
                        className="ai-btn-secondary"
                        onClick={() => {
                            setViewMode('history');
                            loadHistory();
                        }}
                    >
                        <Clock size={16} />
                        <span>Past Imports</span>
                    </button>
                </div>
            </div>

            {/* ───────────────────────────────────────────────────────────── */}
            {/* VIEW MODE: UPLOAD & CONFIGURATION */}
            {/* ───────────────────────────────────────────────────────────── */}
            {viewMode === 'upload' && (
                <div className="ai-upload-grid">
                    {/* Left: Uploader Card */}
                    <div className="ai-dropzone-card">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1.25rem' }}>
                            <h2 className="ai-card-title" style={{ margin: 0 }}>
                                <Upload size={20} color="#4f46e5" />
                                <span>Upload Examination Documents</span>
                            </h2>

                            <div className="ai-upload-tab-switcher" style={{ margin: 0 }}>
                                <button
                                    type="button"
                                    className={`ai-upload-tab-btn ${uploadMode === 'batch' ? 'active' : ''}`}
                                    onClick={() => setUploadMode('batch')}
                                >
                                    <Layers size={14} />
                                    <span>Multi-PDF Batch (Recommended)</span>
                                </button>
                                <button
                                    type="button"
                                    className={`ai-upload-tab-btn ${uploadMode === 'excel' ? 'active' : ''}`}
                                    onClick={() => setUploadMode('excel')}
                                >
                                    <FileSpreadsheet size={14} />
                                    <span>Excel Import (.xlsx)</span>
                                </button>
                                <button
                                    type="button"
                                    className={`ai-upload-tab-btn ${uploadMode === 'single' ? 'active' : ''}`}
                                    onClick={() => setUploadMode('single')}
                                >
                                    <FileText size={14} />
                                    <span>Single Q&A Pair</span>
                                </button>
                            </div>
                        </div>

                        {/* MODE 1: MULTI-PDF BATCH UPLOAD */}
                        {uploadMode === 'batch' ? (
                            <div>
                                <div
                                    className={`ai-dropzone ${isDraggingBatch ? 'dragging' : ''} ${batchFiles.length > 0 ? 'has-file' : ''}`}
                                    onDragOver={(e) => { e.preventDefault(); setIsDraggingBatch(true); }}
                                    onDragLeave={() => setIsDraggingBatch(false)}
                                    onDrop={(e) => {
                                        e.preventDefault();
                                        setIsDraggingBatch(false);
                                        const files = Array.from(e.dataTransfer.files || []).filter(f => f.type === 'application/pdf');
                                        if (files.length === 0) {
                                            showToast('Please drop valid PDF files.');
                                            return;
                                        }
                                        const newItems = files.map(f => {
                                            const lower = f.name.toLowerCase();
                                            const isAns = lower.includes('ans') || lower.includes('sol') || lower.includes('suggested');
                                            return {
                                                file: f,
                                                id: Math.random().toString(36).slice(2, 9),
                                                name: f.name,
                                                size: f.size,
                                                docType: (isAns ? 'SUGGESTED_ANSWER' : 'QUESTION_PAPER') as 'QUESTION_PAPER' | 'SUGGESTED_ANSWER' | 'COMBINED'
                                            };
                                        });
                                        setBatchFiles(prev => [...prev, ...newItems]);
                                    }}
                                    onClick={() => {
                                        const input = document.createElement('input');
                                        input.type = 'file';
                                        input.accept = '.pdf';
                                        input.multiple = true;
                                        input.onchange = (e: any) => {
                                            const files = Array.from(e.target.files || []) as File[];
                                            const newItems = files.map(f => {
                                                const lower = f.name.toLowerCase();
                                                const isAns = lower.includes('ans') || lower.includes('sol') || lower.includes('suggested');
                                                return {
                                                    file: f,
                                                    id: Math.random().toString(36).slice(2, 9),
                                                    name: f.name,
                                                    size: f.size,
                                                    docType: (isAns ? 'SUGGESTED_ANSWER' : 'QUESTION_PAPER') as 'QUESTION_PAPER' | 'SUGGESTED_ANSWER' | 'COMBINED'
                                                };
                                            });
                                            setBatchFiles(prev => [...prev, ...newItems]);
                                        };
                                        input.click();
                                    }}
                                >
                                    <div className="ai-dropzone-icon">
                                        <FolderPlus size={32} />
                                    </div>
                                    <div className="ai-dropzone-label">Drop Multiple Question & Answer PDFs</div>
                                    <div className="ai-dropzone-sub">
                                        Drag and drop multiple question papers and answer sheets simultaneously. Gemini automatically classifies and pairs them.
                                    </div>
                                    <span style={{ fontSize: '0.8rem', color: '#6366f1', fontWeight: 600, marginTop: '0.5rem' }}>
                                        Click to browse or drag PDF files here (Multiple allowed)
                                    </span>
                                </div>

                                {batchFiles.length > 0 && (
                                    <div className="ai-batch-file-list">
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.25rem 0' }}>
                                            <span style={{ fontSize: '0.825rem', fontWeight: 700, color: '#334155' }}>
                                                Batch Documents ({batchFiles.length}):
                                            </span>
                                            <button
                                                type="button"
                                                onClick={() => setBatchFiles([])}
                                                style={{ background: 'none', border: 'none', fontSize: '0.75rem', color: '#ef4444', cursor: 'pointer', fontWeight: 600 }}
                                            >
                                                Clear All
                                            </button>
                                        </div>
                                        {batchFiles.map((bf, idx) => (
                                            <div key={bf.id} className="ai-batch-file-item">
                                                <div className="ai-batch-file-info">
                                                    <div className="ai-batch-file-icon">
                                                        <FileText size={18} />
                                                    </div>
                                                    <div>
                                                        <div className="ai-batch-file-name">{bf.name}</div>
                                                        <div className="ai-batch-file-size">{(bf.size / 1024 / 1024).toFixed(2)} MB</div>
                                                    </div>
                                                </div>

                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                    <select
                                                        className={`ai-doctype-select ${bf.docType === 'QUESTION_PAPER' ? 'qp' : bf.docType === 'SUGGESTED_ANSWER' ? 'ans' : 'comb'}`}
                                                        value={bf.docType}
                                                        onChange={(e) => {
                                                            const updated = [...batchFiles];
                                                            updated[idx].docType = e.target.value as any;
                                                            setBatchFiles(updated);
                                                        }}
                                                    >
                                                        <option value="QUESTION_PAPER">Question Paper</option>
                                                        <option value="SUGGESTED_ANSWER">Suggested Answer</option>
                                                        <option value="COMBINED">Combined Q&A</option>
                                                    </select>

                                                    <button
                                                        type="button"
                                                        onClick={() => setBatchFiles(prev => prev.filter((_, i) => i !== idx))}
                                                        style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '4px' }}
                                                        title="Remove file"
                                                    >
                                                        <X size={16} />
                                                    </button>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ) : uploadMode === 'excel' ? (
                            /* MODE 2: DIRECT EXCEL IMPORT (VERIFICATION WORKSPACE) */
                            <div>
                                <div
                                    className={`ai-dropzone ${isDraggingExcel ? 'dragging' : ''} ${excelFile ? 'has-file' : ''}`}
                                    onDragOver={(e) => { e.preventDefault(); setIsDraggingExcel(true); }}
                                    onDragLeave={() => setIsDraggingExcel(false)}
                                    onDrop={(e) => {
                                        e.preventDefault();
                                        setIsDraggingExcel(false);
                                        const file = e.dataTransfer.files?.[0];
                                        const lower = (file?.name || '').toLowerCase();
                                        if (file && (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv') || file.type.includes('spreadsheet') || file.type.includes('excel') || file.type === 'text/csv')) {
                                            setExcelFile(file);
                                        } else {
                                            showToast('Please drop a valid Excel (.xlsx, .xls) or CSV (.csv) file.');
                                        }
                                    }}
                                    onClick={() => {
                                        const input = document.createElement('input');
                                        input.type = 'file';
                                        input.accept = '.xlsx,.xls,.csv';
                                        input.onchange = (e: any) => {
                                            const file = e.target.files?.[0];
                                            if (file) setExcelFile(file);
                                        };
                                        input.click();
                                    }}
                                >
                                    <div className="ai-dropzone-icon" style={{ color: '#16a34a', background: '#dcfce7' }}>
                                        <FileSpreadsheet size={32} />
                                    </div>
                                    <div className="ai-dropzone-label">Drop Excel (.xlsx) or CSV (.csv) File Here</div>
                                    <div className="ai-dropzone-sub">
                                        Upload master/sample Excel or CSV sheet (supports inline [TABLE]...[/TABLE] blocks). All questions open in Verification Workspace so Admin can inspect, edit, approve &amp; bulk publish.
                                    </div>
                                    {excelFile ? (
                                        <div className="ai-file-preview-badge" style={{ background: '#ecfdf5', borderColor: '#86efac', color: '#166534', marginTop: '0.75rem' }}>
                                            <CheckCircle2 size={16} />
                                            <span>{excelFile.name} ({(excelFile.size / 1024).toFixed(1)} KB)</span>
                                            <button
                                                type="button"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    setExcelFile(null);
                                                }}
                                                style={{ background: 'none', border: 'none', color: '#991b1b', cursor: 'pointer', padding: '0 4px', display: 'flex', alignItems: 'center' }}
                                                title="Remove file"
                                            >
                                                <X size={14} />
                                            </button>
                                        </div>
                                    ) : (
                                        <span style={{ fontSize: '0.8rem', color: '#16a34a', fontWeight: 600, marginTop: '0.5rem' }}>
                                            Click to browse or drag .xlsx / .csv file here
                                        </span>
                                    )}
                                </div>

                                {/* 3 Template Types Download Pill Row */}
                                <div style={{ marginTop: '1.25rem', padding: '1rem', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.825rem', fontWeight: 700, color: '#1e293b' }}>
                                            <FileSpreadsheet size={16} color="#16a34a" />
                                            <span>Official Excel Templates (Download & Fill):</span>
                                        </div>
                                        <span style={{ fontSize: '0.72rem', color: '#64748b' }}>With sample data & financial tables</span>
                                    </div>

                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.6rem' }}>
                                        <button
                                            type="button"
                                            onClick={() => handleDownloadExcelTemplate('master')}
                                            style={{
                                                background: '#ffffff',
                                                border: '1px solid #cbd5e1',
                                                borderRadius: '8px',
                                                padding: '0.6rem 0.75rem',
                                                textAlign: 'left',
                                                cursor: 'pointer',
                                                display: 'flex',
                                                flexDirection: 'column',
                                                gap: '0.2rem',
                                                transition: 'all 0.15s'
                                            }}
                                            title="Download Master 3-in-1 Excel template with MCQs, Case Scenarios, and Multi-part Descriptive problems"
                                        >
                                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#1e3a5f' }}>Master 3-in-1 Format</span>
                                                <Download size={14} color="#2563eb" />
                                            </div>
                                            <span style={{ fontSize: '0.7rem', color: '#64748b' }}>MCQ + Case Scenario + Descriptive</span>
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() => handleDownloadExcelTemplate('descriptive')}
                                            style={{
                                                background: '#ffffff',
                                                border: '1px solid #bbf7d0',
                                                borderRadius: '8px',
                                                padding: '0.6rem 0.75rem',
                                                textAlign: 'left',
                                                cursor: 'pointer',
                                                display: 'flex',
                                                flexDirection: 'column',
                                                gap: '0.2rem',
                                                transition: 'all 0.15s'
                                            }}
                                            title="Download Descriptive Problem Template with financial tables in both question and answer (Balance Sheet, P&L, EPS, etc.)"
                                        >
                                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#047857' }}>Descriptive with Tables</span>
                                                <Download size={14} color="#059669" />
                                            </div>
                                            <span style={{ fontSize: '0.7rem', color: '#64748b' }}>Q&A Financial Tables Included</span>
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() => handleDownloadExcelTemplate('case_scenario')}
                                            style={{
                                                background: '#ffffff',
                                                border: '1px solid #ddd6fe',
                                                borderRadius: '8px',
                                                padding: '0.6rem 0.75rem',
                                                textAlign: 'left',
                                                cursor: 'pointer',
                                                display: 'flex',
                                                flexDirection: 'column',
                                                gap: '0.2rem',
                                                transition: 'all 0.15s'
                                            }}
                                            title="Download Case Scenario Template with narrative passage and linked MCQs"
                                        >
                                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#6d28d9' }}>Case Scenario Template</span>
                                                <Download size={14} color="#7c3aed" />
                                            </div>
                                            <span style={{ fontSize: '0.7rem', color: '#64748b' }}>Passages + Linked MCQs</span>
                                        </button>

                                        <button
                                            type="button"
                                            onClick={() => handleDownloadExcelTemplate('mcq')}
                                            style={{
                                                background: '#ffffff',
                                                border: '1px solid #fed7aa',
                                                borderRadius: '8px',
                                                padding: '0.6rem 0.75rem',
                                                textAlign: 'left',
                                                cursor: 'pointer',
                                                display: 'flex',
                                                flexDirection: 'column',
                                                gap: '0.2rem',
                                                transition: 'all 0.15s'
                                            }}
                                            title="Download Standard MCQ Template"
                                        >
                                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#c2410c' }}>MCQ Question Template</span>
                                                <Download size={14} color="#ea580c" />
                                            </div>
                                            <span style={{ fontSize: '0.7rem', color: '#64748b' }}>A/B/C/D Options & Explanations</span>
                                        </button>
                                    </div>
                                </div>

                                {/* Verification Workflow Highlight Banner */}
                                <div style={{ marginTop: '0.75rem', padding: '0.75rem 1rem', background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: '10px', display: 'flex', alignItems: 'flex-start', gap: '0.6rem' }}>
                                    <Sparkles size={18} color="#2563eb" style={{ flexShrink: 0, marginTop: '2px' }} />
                                    <div style={{ fontSize: '0.775rem', color: '#1e40af', lineHeight: 1.45 }}>
                                        <strong>Editable Verification Model:</strong> Excel uploads are loaded straight into the interactive verification workspace where you can preview questions, inspect financial tables in both question and answer, test solutions, edit inline, and click <strong>"Verify and Publish All Questions"</strong> when satisfied.
                                    </div>
                                </div>
                            </div>
                        ) : (
                            /* MODE 3: SINGLE Q&A PAIR DROPZONES */
                            <div>
                                <div className="ai-dropzones-wrapper">
                                    {/* Question Paper Dropzone */}
                                    <div
                                        className={`ai-dropzone ${isDraggingQp ? 'dragging' : ''} ${qpFile ? 'has-file' : ''}`}
                                        onDragOver={(e) => { e.preventDefault(); setIsDraggingQp(true); }}
                                        onDragLeave={() => setIsDraggingQp(false)}
                                        onDrop={(e) => {
                                            e.preventDefault();
                                            setIsDraggingQp(false);
                                            const file = e.dataTransfer.files?.[0];
                                            if (file && file.type === 'application/pdf') setQpFile(file);
                                            else showToast('Please drop a valid PDF file.');
                                        }}
                                        onClick={() => {
                                            const input = document.createElement('input');
                                            input.type = 'file';
                                            input.accept = '.pdf';
                                            input.onchange = (e: any) => {
                                                const file = e.target.files?.[0];
                                                if (file) setQpFile(file);
                                            };
                                            input.click();
                                        }}
                                    >
                                        <div className="ai-dropzone-icon">
                                            <FileText size={26} />
                                        </div>
                                        <div className="ai-dropzone-label">PDF 1: Question Paper</div>
                                        <div className="ai-dropzone-sub">ICAI Question Paper with MCQs & Problems</div>
                                        {qpFile ? (
                                            <div className="ai-file-preview-badge">
                                                <CheckCircle2 size={16} />
                                                <span>{qpFile.name} ({(qpFile.size / 1024 / 1024).toFixed(1)} MB)</span>
                                            </div>
                                        ) : (
                                            <span style={{ fontSize: '0.8rem', color: '#6366f1', fontWeight: 600 }}>Click to browse or drag PDF here</span>
                                        )}
                                    </div>

                                    {/* Answer Sheet Dropzone */}
                                    <div
                                        className={`ai-dropzone ${isDraggingAns ? 'dragging' : ''} ${ansFile ? 'has-file' : ''}`}
                                        onDragOver={(e) => { e.preventDefault(); setIsDraggingAns(true); }}
                                        onDragLeave={() => setIsDraggingAns(false)}
                                        onDrop={(e) => {
                                            e.preventDefault();
                                            setIsDraggingAns(false);
                                            const file = e.dataTransfer.files?.[0];
                                            if (file && file.type === 'application/pdf') setAnsFile(file);
                                            else showToast('Please drop a valid PDF file.');
                                        }}
                                        onClick={() => {
                                            const input = document.createElement('input');
                                            input.type = 'file';
                                            input.accept = '.pdf';
                                            input.onchange = (e: any) => {
                                                const file = e.target.files?.[0];
                                                if (file) setAnsFile(file);
                                            };
                                            input.click();
                                        }}
                                    >
                                        <div className="ai-dropzone-icon">
                                            <FileSpreadsheet size={26} />
                                        </div>
                                        <div className="ai-dropzone-label">PDF 2: Official Answer Sheet</div>
                                        <div className="ai-dropzone-sub">Suggested answers & working notes (Optional)</div>
                                        {ansFile ? (
                                            <div className="ai-file-preview-badge">
                                                <CheckCircle2 size={16} />
                                                <span>{ansFile.name} ({(ansFile.size / 1024 / 1024).toFixed(1)} MB)</span>
                                            </div>
                                        ) : (
                                            <span style={{ fontSize: '0.8rem', color: '#6366f1', fontWeight: 600 }}>Click to browse or drag PDF here</span>
                                        )}
                                    </div>
                                </div>

                                {qpFile && (
                                    <div style={{ marginTop: '1.25rem', padding: '0.85rem', background: '#f8fafc', borderRadius: '10px', fontSize: '0.85rem', color: '#475569', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                        <span>📄 Detected <strong>{qpNumPages} pages</strong> in Question Paper</span>
                                        <span style={{ color: '#16a34a', fontWeight: 600 }}>Ready for Gemini Extraction</span>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    {/* Right: Academic Context & Launch */}
                    <div className="ai-config-card">
                        <h2 className="ai-card-title">
                            <Layers size={20} color="#4f46e5" />
                            <span>Exam Classification & Target</span>
                        </h2>

                        {(uploadMode !== 'excel' || overrideExcelClassification) ? (
                            <>
                                {/* QUALIFICATION NAME */}
                                <div className="ai-form-group">
                                    <label className="ai-form-label">QUALIFICATION NAME</label>
                                    <select
                                        className="ai-form-select"
                                        value={selectedQualification}
                                        onChange={(e) => handleQualificationChange(e.target.value)}
                                    >
                                        <option value="">Select Qualification...</option>
                                        {qualifications.map(q => (
                                            <option key={q} value={q}>{q}</option>
                                        ))}
                                    </select>
                                </div>

                                {/* COURSE LEVEL */}
                                <div className="ai-form-group">
                                    <label className="ai-form-label">COURSE LEVEL</label>
                                    <select
                                        className="ai-form-select"
                                        value={icaiFilter.levelId || ''}
                                        onChange={(e) => handleLevelChange(e.target.value)}
                                        disabled={filteredLevels.length === 0}
                                    >
                                        <option value="">{levelsLoading ? 'Loading course levels...' : 'Select Course Level...'}</option>
                                        {filteredLevels.map((l: any) => (
                                            <option key={l.id} value={String(l.id)}>{l.name}</option>
                                        ))}
                                    </select>
                                </div>

                                {/* PAPER */}
                                <div className="ai-form-group">
                                    <label className="ai-form-label">PAPER</label>
                                    <select
                                        className="ai-form-select"
                                        value={icaiFilter.paperId || ''}
                                        onChange={(e) => handlePaperChange(e.target.value)}
                                        disabled={!icaiFilter.levelId || papersLoading}
                                    >
                                        <option value="">{papersLoading ? 'Loading papers...' : 'Select Paper...'}</option>
                                        {papers.map((p: any) => (
                                            <option key={p.id} value={String(p.id)}>
                                                {p.code ? `${p.code} - ${p.name}` : p.name}
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                {/* CHAPTER (OPTIONAL) */}
                                {icaiFilter.paperId && chapters.length > 0 && (
                                    <div className="ai-form-group">
                                        <label className="ai-form-label">CHAPTER (OPTIONAL)</label>
                                        <select
                                            className="ai-form-select"
                                            value={icaiFilter.chapterId || ''}
                                            onChange={(e) => setIcaiFilter(prev => ({ ...prev, chapterId: e.target.value }))}
                                        >
                                            <option value="">All Chapters / General (Optional)</option>
                                            {chapters.map((ch: any) => (
                                                <option key={ch.id} value={String(ch.id)}>{ch.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                )}

                                <div className="ai-form-group">
                                    <label className="ai-form-label">Exam Month & Year</label>
                                    <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: '0.5rem' }}>
                                        <input
                                            type="text"
                                            className="ai-form-input"
                                            value={examSession}
                                            onChange={(e) => setExamSession(e.target.value)}
                                            placeholder="Month (e.g. May)"
                                        />
                                        <input
                                            type="number"
                                            className="ai-form-input"
                                            value={examYear}
                                            onChange={(e) => setExamYear(e.target.value)}
                                            placeholder="2026"
                                        />
                                    </div>
                                </div>

                                <div className="ai-form-group">
                                    <label className="ai-form-label">Question Paper Source</label>
                                    {uploadMode === 'excel' ? (
                                        <select
                                            className="ai-form-select"
                                            value={excelSource}
                                            onChange={(e) => setExcelSource(e.target.value)}
                                        >
                                            <option value="">Use Excel Row SOURCE Column (Recommended)</option>
                                            <option value="PYQ">PYQ</option>
                                            <option value="Suggested Answers">Suggested Answers</option>
                                            <option value="RTP">RTP</option>
                                            <option value="MTP-01">MTP-01</option>
                                            <option value="MTP-02">MTP-02</option>
                                            <option value="Mock Test Paper – Series I">Mock Test Paper – Series I</option>
                                            <option value="Mock Test Paper – Series II">Mock Test Paper – Series II</option>
                                            <option value="Revision Test Paper (RTP)">Revision Test Paper (RTP)</option>
                                            <option value="Suggested Answers / Past Exam">Suggested Answers / Past Exam</option>
                                            <option value="Study Material Practice Question">Study Material Practice Question</option>
                                        </select>
                                    ) : (
                                        <select
                                            className="ai-form-select"
                                            value={source}
                                            onChange={(e) => setSource(e.target.value)}
                                        >
                                            <option value="Mock Test Paper – Series I">Mock Test Paper – Series I</option>
                                            <option value="Mock Test Paper – Series II">Mock Test Paper – Series II</option>
                                            <option value="Revision Test Paper (RTP)">Revision Test Paper (RTP)</option>
                                            <option value="Suggested Answers / Past Exam">Suggested Answers / Past Exam</option>
                                            <option value="Study Material Practice Question">Study Material Practice Question</option>
                                        </select>
                                    )}
                                </div>
                            </>
                        ) : (
                            <div style={{
                                padding: '0.9rem 1rem',
                                borderRadius: '10px',
                                background: '#ecfdf5',
                                border: '1px solid #a7f3d0',
                                color: '#065f46',
                                marginBottom: '1rem',
                                fontSize: '0.82rem',
                                lineHeight: 1.5
                            }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontWeight: 700, marginBottom: '0.35rem', color: '#047857' }}>
                                    <Layers size={15} />
                                    <span>Excel Auto Mode (No Changes Applied)</span>
                                </div>
                                <div>
                                    <strong>Course Level, Paper, Chapter, Topic, Source, Month &amp; Year</strong> will be taken directly from your Excel file without any default override (e.g., CA Final stays CA Final).
                                </div>
                            </div>
                        )}

                        {/* Question Format Selector (MCQ Only / Which Type Selected) */}
                        <div className="ai-form-group">
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
                                <label className="ai-form-label" style={{ margin: 0 }}>Target Question Type</label>
                                <span style={{ fontSize: '0.72rem', color: '#6366f1', fontWeight: 700 }}>Extract Type Only</span>
                            </div>
                            <select
                                className="ai-form-select"
                                value={targetQuestionType}
                                onChange={(e) => setTargetQuestionType(e.target.value as any)}
                            >
                                <option value="ALL">All Question Types (MCQs & Descriptive)</option>
                                <option value="MCQ">🎯 MCQs Only (Extract & Import MCQs Only)</option>
                                <option value="DESCRIPTIVE">📝 Descriptive / Practical Problems Only</option>
                                <option value="CASE_SCENARIO">📖 Case Scenarios Only</option>
                            </select>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.35rem', marginTop: '0.4rem' }}>
                                <button
                                    type="button"
                                    onClick={() => setTargetQuestionType('ALL')}
                                    style={{
                                        padding: '0.4rem 0.3rem',
                                        fontSize: '0.75rem',
                                        fontWeight: targetQuestionType === 'ALL' ? 700 : 500,
                                        borderRadius: '6px',
                                        border: targetQuestionType === 'ALL' ? '1.5px solid #4f46e5' : '1px solid #cbd5e1',
                                        background: targetQuestionType === 'ALL' ? '#eef2ff' : '#ffffff',
                                        color: targetQuestionType === 'ALL' ? '#4f46e5' : '#64748b',
                                        cursor: 'pointer'
                                    }}
                                >
                                    All Types
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setTargetQuestionType('MCQ')}
                                    style={{
                                        padding: '0.4rem 0.3rem',
                                        fontSize: '0.75rem',
                                        fontWeight: targetQuestionType === 'MCQ' ? 700 : 500,
                                        borderRadius: '6px',
                                        border: targetQuestionType === 'MCQ' ? '1.5px solid #059669' : '1px solid #cbd5e1',
                                        background: targetQuestionType === 'MCQ' ? '#ecfdf5' : '#ffffff',
                                        color: targetQuestionType === 'MCQ' ? '#059669' : '#64748b',
                                        cursor: 'pointer'
                                    }}
                                >
                                    🎯 MCQ Only
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setTargetQuestionType('DESCRIPTIVE')}
                                    style={{
                                        padding: '0.4rem 0.3rem',
                                        fontSize: '0.75rem',
                                        fontWeight: targetQuestionType === 'DESCRIPTIVE' ? 700 : 500,
                                        borderRadius: '6px',
                                        border: targetQuestionType === 'DESCRIPTIVE' ? '1.5px solid #2563eb' : '1px solid #cbd5e1',
                                        background: targetQuestionType === 'DESCRIPTIVE' ? '#eff6ff' : '#ffffff',
                                        color: targetQuestionType === 'DESCRIPTIVE' ? '#2563eb' : '#64748b',
                                        cursor: 'pointer'
                                    }}
                                >
                                    📝 Descriptive
                                </button>
                            </div>
                        </div>

                        {uploadMode === 'excel' && (
                            <label style={{
                                display: 'flex',
                                alignItems: 'flex-start',
                                gap: '0.45rem',
                                fontSize: '0.76rem',
                                color: '#475569',
                                fontWeight: 600,
                                marginBottom: '0.85rem',
                                padding: '0.55rem 0.65rem',
                                background: '#f8fafc',
                                border: '1px solid #e2e8f0',
                                borderRadius: '8px',
                                cursor: 'pointer'
                            }}>
                                <input
                                    type="checkbox"
                                    checked={overrideExcelClassification}
                                    onChange={(e) => setOverrideExcelClassification(e.target.checked)}
                                    style={{ marginTop: '2px' }}
                                />
                                <span>Manually override Excel columns (unchecked = keep Excel Level, Paper, Chapter, Source, Month &amp; Year as-is)</span>
                            </label>
                        )}

                        {uploadMode === 'excel' ? (
                            <button
                                className="ai-process-btn"
                                onClick={handleUploadExcelToVerification}
                                disabled={!excelFile || isUploadingExcel}
                                style={{
                                    background: !excelFile || isUploadingExcel ? '#cbd5e1' : 'linear-gradient(135deg, #15803d 0%, #059669 100%)',
                                    boxShadow: !excelFile || isUploadingExcel ? 'none' : '0 4px 14px rgba(21, 128, 61, 0.35)',
                                    cursor: !excelFile || isUploadingExcel ? 'not-allowed' : 'pointer'
                                }}
                            >
                                {isUploadingExcel ? (
                                    <>
                                        <RefreshCw size={20} className="spin" />
                                        <span>Parsing Excel & Creating Verification Workspace...</span>
                                    </>
                                ) : (
                                    <>
                                        <FileSpreadsheet size={20} />
                                        <span>Import Excel to Verification Workspace</span>
                                    </>
                                )}
                            </button>
                        ) : uploadMode === 'batch' ? (
                            <button
                                className="ai-process-btn"
                                onClick={handleStartBatchImport}
                                disabled={batchFiles.length === 0 || isStarting}
                            >
                                {isStarting ? (
                                    <>
                                        <RefreshCw size={20} className="spin" />
                                        <span>Initializing Batch Pipeline...</span>
                                    </>
                                ) : (
                                    <>
                                        <Sparkles size={20} />
                                        <span>Process Batch ({batchFiles.length} Docs) with Gemini</span>
                                    </>
                                )}
                            </button>
                        ) : (
                            <button
                                className="ai-process-btn"
                                onClick={handleStartImport}
                                disabled={!qpFile || isStarting}
                            >
                                {isStarting ? (
                                    <>
                                        <RefreshCw size={20} className="spin" />
                                        <span>Initializing Pipeline...</span>
                                    </>
                                ) : (
                                    <>
                                        <Sparkles size={20} />
                                        <span>Process & Import Questions</span>
                                    </>
                                )}
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* ───────────────────────────────────────────────────────────── */}
            {/* VIEW MODE: ANIMATED PROCESSING PIPELINE */}
            {/* ───────────────────────────────────────────────────────────── */}
            {viewMode === 'processing' && (activeJob || activeBatch) && (() => {
                const currentStageLabel = activeJob?.stage_label || activeBatch?.stage_label || 'Extracting questions, options, ledger tables, and matching solutions...';
                const currentProgress = activeJob?.progress_percent || activeBatch?.progress_percent || 15;
                const currentStatus = activeJob?.status || activeBatch?.status || 'processing';
                const displayName = activeBatch ? activeBatch.name : 'Examination Papers';

                return (
                    <div className="ai-processing-card">
                        <div style={{ width: '64px', height: '64px', borderRadius: '50%', background: '#eef2ff', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 1.5rem', color: '#4f46e5' }}>
                            <RefreshCw size={32} className="spin" />
                        </div>

                        <h2 style={{ fontSize: '1.65rem', fontWeight: 800, margin: '0 0 0.5rem', color: '#0f172a' }}>
                            Processing {displayName}
                        </h2>
                        <p style={{ color: '#64748b', fontSize: '0.95rem', margin: 0 }}>
                            {currentStageLabel}
                        </p>

                        <div className="ai-progress-track">
                            <div className="ai-progress-bar" style={{ width: `${currentProgress}%` }} />
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', color: '#64748b', fontWeight: 600 }}>
                            <span>Stage: {currentStatus}</span>
                            <span>{currentProgress}% Complete</span>
                        </div>

                        {/* Timeline Steps */}
                        <div className="ai-timeline-steps">
                            <div className={`ai-timeline-step ${currentProgress >= 20 ? 'completed' : 'active'}`}>
                                <div className="ai-timeline-dot">1</div>
                                <span>PDF Extraction</span>
                            </div>
                            <div className={`ai-timeline-step ${currentProgress >= 35 ? 'completed' : currentProgress >= 20 ? 'active' : ''}`}>
                                <div className="ai-timeline-dot">2</div>
                                <span>Metadata</span>
                            </div>
                            <div className={`ai-timeline-step ${currentProgress >= 60 ? 'completed' : currentProgress >= 35 ? 'active' : ''}`}>
                                <div className="ai-timeline-dot">3</div>
                                <span>Question AI</span>
                            </div>
                            <div className={`ai-timeline-step ${currentProgress >= 80 ? 'completed' : currentProgress >= 60 ? 'active' : ''}`}>
                                <div className="ai-timeline-dot">4</div>
                                <span>Answer AI</span>
                            </div>
                            <div className={`ai-timeline-step ${currentProgress >= 95 ? 'completed' : currentProgress >= 80 ? 'active' : ''}`}>
                                <div className="ai-timeline-dot">5</div>
                                <span>Matching</span>
                            </div>
                            <div className={`ai-timeline-step ${currentProgress >= 100 ? 'completed' : ''}`}>
                                <div className="ai-timeline-dot">6</div>
                                <span>Review</span>
                            </div>
                        </div>

                        <div style={{ marginTop: '2.5rem', display: 'flex', justifyContent: 'center', gap: '1rem' }}>
                            <button
                                className="ai-btn-secondary"
                                onClick={() => setViewMode('upload')}
                            >
                                Cancel & Return
                            </button>
                            {(activeJob?.extracted_payload || activeBatch?.extracted_payload) && (
                                <button
                                    className="ai-btn-publish"
                                    onClick={() => setViewMode('workspace')}
                                >
                                    <Eye size={16} />
                                    <span>Open Review Workspace</span>
                                </button>
                            )}
                        </div>
                    </div>
                );
            })()}

            {/* ───────────────────────────────────────────────────────────── */}
            {/* VIEW MODE: 3-PANEL REVIEW WORKSPACE */}
            {/* ───────────────────────────────────────────────────────────── */}
            {viewMode === 'workspace' && activeJob && (
                <div className="ai-workspace-container">
                    {/* Top Workspace Stats Bar */}
                    <div className="ai-workspace-topbar">
                        <div className="ai-metrics-group">
                            {isExcelBatch ? (
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', background: '#dcfce7', color: '#15803d', fontSize: '0.8rem', fontWeight: 800, padding: '0.3rem 0.75rem', borderRadius: '6px', border: '1px solid #86efac' }}>
                                    <FileSpreadsheet size={16} />
                                    <span>Excel Approval Workspace: {activeBatch?.name || activeJob?.question_pdf_filename || 'Excel Import'}</span>
                                </div>
                            ) : activeBatch ? (
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', background: '#ede9fe', color: '#6d28d9', fontSize: '0.785rem', fontWeight: 800, padding: '0.25rem 0.65rem', borderRadius: '6px', border: '1px solid #ddd6fe' }}>
                                    <Layers size={14} />
                                    <span>Batch: {activeBatch.name}</span>
                                </div>
                            ) : null}
                            <div className="ai-metric-item">
                                <Database size={16} color="#6366f1" />
                                <span>Total: <strong>{allQuestions.length}</strong></span>
                            </div>
                            <div className="ai-metric-item">
                                <CheckCircle2 size={16} color="#10b981" />
                                <span>Approved: <strong>{allQuestions.filter(q => q.is_approved).length}</strong></span>
                            </div>
                            {totalTablesCount > 0 && (
                                <div className="ai-metric-item" style={{ background: '#f0fdf4', borderColor: '#bbf7d0', color: '#15803d' }}>
                                    <FileSpreadsheet size={15} color="#16a34a" />
                                    <span>Tables: <strong>{totalTablesCount}</strong></span>
                                </div>
                            )}
                            <input
                                ref={repairTablesInputRef}
                                type="file"
                                accept=".xlsx,.xls,.csv"
                                style={{ display: 'none' }}
                                onChange={(e) => {
                                    const picked = e.target.files?.[0];
                                    e.target.value = '';
                                    if (picked) handleRepairMissingTablesFromFile(picked);
                                }}
                            />
                            <div className="ai-metric-item" style={{ cursor: 'pointer' }} onClick={() => handleSetQTypeFilter('MCQ')}>
                                <span style={{ fontSize: '0.85rem' }}>🎯</span>
                                <span>MCQs: <strong>{mcqCount}</strong></span>
                            </div>
                            <div className="ai-metric-item" style={{ cursor: 'pointer' }} onClick={() => handleSetQTypeFilter('SCENARIO')}>
                                <span style={{ fontSize: '0.85rem' }}>📖</span>
                                <span>Scenarios: <strong>{scenarioCount}</strong></span>
                            </div>
                            <div className="ai-metric-item" style={{ cursor: 'pointer' }} onClick={() => handleSetQTypeFilter('DESCRIPTIVE')}>
                                <span style={{ fontSize: '0.85rem' }}>📝</span>
                                <span>Problems: <strong>{descriptiveCount}</strong></span>
                            </div>
                            {!isExcelBatch && (
                                <>
                                    <div className="ai-metric-item">
                                        <Clock size={16} color="#64748b" />
                                        <span>Time: <strong>{activeJob.processing_time_seconds || 0}s</strong></span>
                                    </div>
                                    <div className="ai-metric-item">
                                        <DollarSign size={16} color="#10b981" />
                                        <span>Est. Cost: <strong>${(activeJob.estimated_cost_usd || 0).toFixed(4)}</strong></span>
                                    </div>
                                </>
                            )}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                            {!isExcelBatch && (activeDoc?.file_url || activeJob?.question_pdf_url) && (
                                <a
                                    href={activeDoc?.file_url || activeJob?.question_pdf_url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="ai-btn-secondary"
                                    style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#4f46e5', borderColor: '#c7d2fe', background: '#eef2ff' }}
                                    title="Open original examination PDF in a new tab"
                                >
                                    <FileText size={15} />
                                    <span>View Original PDF ↗</span>
                                </a>
                            )}

                            <button
                                className="ai-btn-secondary"
                                onClick={() => handleOpenAuditLogs()}
                                title="View batch audit history and publish events"
                            >
                                <History size={15} />
                                <span>Audit Logs</span>
                            </button>

                            <button
                                className="ai-btn-secondary"
                                onClick={handleSaveDraft}
                                disabled={isSavingDraft}
                            >
                                <Save size={15} />
                                <span>{isSavingDraft ? 'Saving...' : 'Save Draft'}</span>
                            </button>

                            {isExcelBatch && missingTablesTotal > 0 && (
                                <button
                                    type="button"
                                    className="ai-btn-secondary"
                                    onClick={() => handleRepairMissingTablesFromFile(null)}
                                    disabled={isRepairingTables}
                                    title="Re-sync table data directly from your Excel or CSV file"
                                >
                                    <RefreshCw size={15} className={isRepairingTables ? 'spin' : ''} />
                                    <span>{isRepairingTables ? 'Syncing...' : 'Sync Excel'}</span>
                                </button>
                            )}

                            <button
                                className="ai-btn-secondary"
                                onClick={handleApproveAll}
                                style={{ borderColor: '#10b981', color: '#10b981' }}
                            >
                                <Check size={15} />
                                <span>Approve All</span>
                            </button>

                            {allQuestions.filter(q => q.is_approved).length > 0 && allQuestions.filter(q => q.is_approved).length < allQuestions.length && (
                                <button
                                    className="ai-btn-secondary"
                                    onClick={handlePublish}
                                    disabled={isPublishing}
                                    style={{ borderColor: '#6366f1', color: '#4f46e5' }}
                                    title="Publish only questions marked as approved"
                                >
                                    <ShieldCheck size={15} />
                                    <span>Publish Approved ({allQuestions.filter(q => q.is_approved).length})</span>
                                </button>
                            )}

                            <button
                                className="ai-btn-publish"
                                onClick={handlePublishAll}
                                disabled={isPublishing}
                                style={{
                                    background: 'linear-gradient(135deg, #15803d 0%, #059669 100%)',
                                    boxShadow: '0 4px 14px rgba(21, 128, 61, 0.35)',
                                    fontWeight: 800
                                }}
                                title="Approve and publish all questions directly to the live Question Bank in one click"
                            >
                                <ShieldCheck size={16} />
                                <span>{isPublishing ? 'Publishing...' : `Approve & Publish All (${allQuestions.length})`}</span>
                            </button>

                            <button
                                className="ai-btn-secondary"
                                onClick={() => {
                                    if (activeBatch) {
                                        handleDeleteBatch(activeBatch.id, activeBatch.name);
                                    } else if (activeJob) {
                                        handleDeleteJob(activeJob.id, activeJob.question_pdf_filename);
                                    }
                                }}
                                style={{ borderColor: '#fca5a5', color: '#dc2626', backgroundColor: '#fef2f2' }}
                                title="Delete this import job/batch permanently"
                            >
                                <Trash2 size={15} />
                                <span>Delete</span>
                            </button>
                        </div>
                    </div>

                    {/* Model Format Filter Bar */}
                    <div className="ai-type-filter-bar">
                        <span style={{ fontSize: '0.75rem', fontWeight: 800, color: '#64748b', marginRight: '0.25rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                            Filter Model Format:
                        </span>
                        <button
                            type="button"
                            className={`ai-type-filter-chip ${qTypeFilter === 'ALL' ? 'active' : ''}`}
                            onClick={() => handleSetQTypeFilter('ALL')}
                        >
                            <span>All Questions</span>
                            <span style={{ opacity: 0.8, fontSize: '0.72rem' }}>({allNavItems.length})</span>
                        </button>
                        <button
                            type="button"
                            className={`ai-type-filter-chip ${qTypeFilter === 'MCQ' ? 'active mcq' : ''}`}
                            onClick={() => handleSetQTypeFilter('MCQ')}
                        >
                            <span>🎯 MCQ Model</span>
                            <span style={{ opacity: 0.8, fontSize: '0.72rem' }}>({mcqCount})</span>
                        </button>
                        <button
                            type="button"
                            className={`ai-type-filter-chip ${qTypeFilter === 'SCENARIO' ? 'active scenario' : ''}`}
                            onClick={() => handleSetQTypeFilter('SCENARIO')}
                        >
                            <span>📖 Case Scenarios</span>
                            <span style={{ opacity: 0.8, fontSize: '0.72rem' }}>({scenarioCount})</span>
                        </button>
                        <button
                            type="button"
                            className={`ai-type-filter-chip ${qTypeFilter === 'DESCRIPTIVE' ? 'active descriptive' : ''}`}
                            onClick={() => handleSetQTypeFilter('DESCRIPTIVE')}
                        >
                            <span>📝 Normal / Descriptive</span>
                            <span style={{ opacity: 0.8, fontSize: '0.72rem' }}>({descriptiveCount})</span>
                        </button>
                    </div>

                    {/* Question Selector Strip */}
                    <div className="ai-q-selector-strip" ref={stripRef}>
                        {filteredNavItems.length === 0 ? (
                            <div style={{ padding: '0.5rem 1rem', fontSize: '0.8rem', color: '#64748b', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <span>No questions match this format filter.</span>
                                <button
                                    type="button"
                                    onClick={() => handleSetQTypeFilter('ALL')}
                                    style={{ border: 'none', background: '#e2e8f0', padding: '0.2rem 0.5rem', borderRadius: '4px', cursor: 'pointer', fontSize: '0.75rem', fontWeight: 600 }}
                                >
                                    Show All ({allNavItems.length})
                                </button>
                            </div>
                        ) : (
                            filteredNavItems.map((item) => {
                                const isSelected = item.questionId === currentQuestion?.question_id &&
                                    (item.subIdx === -1 || item.subIdx === activeSubQuestionIdx);
                                const isApproved = item.isApproved;
                                const isFlagged = item.isFlagged;

                                return (
                                    <button
                                        key={item.navId}
                                        className={`ai-q-pill-btn ${isSelected ? 'active' : ''} ${isApproved ? 'approved' : ''} ${isFlagged ? 'flagged' : ''}`}
                                        onClick={() => navigateToNavItem(item)}
                                        title={item.isSub ? `Sub-Question ${item.label} (${item.marks} Marks)` : `Question ${item.label} (${item.marks} Marks)`}
                                    >
                                        {isApproved ? <Check size={13} /> : isFlagged ? <AlertTriangle size={13} /> : null}
                                        <span className={`ai-pill-type-tag ${item.badgeType.toLowerCase()}`}>
                                            {item.badgeType}
                                        </span>
                                        <span>{item.label}</span>
                                        <span style={{ fontSize: '0.7rem', opacity: 0.8 }}>({item.marks}M)</span>
                                    </button>
                                );
                            })
                        )}

                        {/* Add Question Manually to Batch Button */}
                        <button
                            type="button"
                            onClick={() => {
                                if (activeBatch?.id) sessionStorage.setItem('ai_import_active_batch_id', activeBatch.id);
                                if (activeJob?.id) sessionStorage.setItem('ai_import_active_job_id', activeJob.id);
                                const nextQNum = String(allQuestions.length + 1);
                                navigate('/admin/questions/new', {
                                    state: {
                                        isFromAiImport: true,
                                        isNewForBatch: true,
                                        batchId: activeBatch?.id,
                                        jobId: activeJob?.id,
                                        prefillQuestion: {
                                            question_id: `manual_q_${Date.now()}`,
                                            question_number: nextQNum,
                                            source: activeJob?.source || activeBatch?.source || 'Mock Test Paper',
                                            year: activeJob?.exam_year || activeBatch?.exam_year || 2026,
                                            attempt: activeJob?.exam_session || activeBatch?.exam_session || 'MAY',
                                            paper_id: effectivePaperId,
                                            level_id: effectiveLevelId,
                                        }
                                    }
                                });
                            }}
                            style={{
                                padding: '0.4rem 0.85rem',
                                borderRadius: '9999px',
                                border: '1.5px dashed #6366f1',
                                background: '#f5f3ff',
                                color: '#4f46e5',
                                fontSize: '0.78rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '0.35rem',
                                whiteSpace: 'nowrap',
                                transition: 'all 0.2s ease',
                                flexShrink: 0
                            }}
                            title="Add a new question manually to this batch and continue reviewing"
                        >
                            <Plus size={14} />
                            <span>+ Add Question Manually</span>
                        </button>
                    </div>

                    {/* Sub-Questions / Sub-Parts Strip for Active Question */}
                    {currentQuestion && (
                        (currentQuestion.subquestions && currentQuestion.subquestions.length > 0) ||
                        (currentQuestion.sub_questions && currentQuestion.sub_questions.length > 0) ||
                        currentQuestion.question_type === 'CASE_SCENARIO' ||
                        currentQuestion.question_type === 'ACCOUNTING_PROBLEM' ||
                        (currentQuestion.case_scenario_passage && currentQuestion.case_scenario_passage.trim().length > 0)
                    ) && (() => {
                        const activeSubList = currentQuestion.subquestions || currentQuestion.sub_questions || [];
                        const totalSubMarks = activeSubList.reduce((acc: number, sq: any) => acc + (parseFloat(sq.marks) || 0), 0);
                        const parentMarks = parseFloat(currentQuestion.marks) || 0;

                        if (activeSubList.length === 0) {
                            return (
                                <div className="ai-subparts-selector-strip">
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexShrink: 0 }}>
                                        <span style={{ fontSize: '0.74rem', fontWeight: 900, color: '#1e293b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                                            SUB-PARTS:
                                        </span>
                                        <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                                            (0 sub-parts)
                                        </span>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            handleAddSubQuestion();
                                            setTimeout(() => handleJumpToSubQuestion(0), 100);
                                        }}
                                        style={{
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            gap: '0.3rem',
                                            padding: '0.28rem 0.65rem',
                                            borderRadius: '6px',
                                            border: '1.5px dashed #6366f1',
                                            background: '#ffffff',
                                            color: '#4f46e5',
                                            fontSize: '0.76rem',
                                            fontWeight: 700,
                                            cursor: 'pointer',
                                            whiteSpace: 'nowrap'
                                        }}
                                    >
                                        <Plus size={13} />
                                        <span>+ Add Sub-Question {currentQuestion.question_number}(a)</span>
                                    </button>
                                </div>
                            );
                        }

                        return (
                            <div className="ai-subparts-selector-strip">
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexShrink: 0 }}>
                                    <span style={{
                                        fontSize: '0.74rem',
                                        fontWeight: 900,
                                        color: '#1e293b',
                                        textTransform: 'uppercase',
                                        letterSpacing: '0.05em'
                                    }}>
                                        SUB-PARTS:
                                    </span>
                                    <span style={{
                                        fontSize: '0.7rem',
                                        fontWeight: 800,
                                        padding: '0.1rem 0.45rem',
                                        borderRadius: '9999px',
                                        background: '#e0e7ff',
                                        color: '#4338ca'
                                    }}>
                                        {activeSubList.length} parts {parentMarks > 0 ? `(${totalSubMarks || parentMarks}M)` : ''}
                                    </span>
                                </div>

                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'nowrap' }}>
                                    {activeSubList.map((sq: any, sIdx: number) => {
                                        const sqId = sq.identifier || sq.sub_question_number || `${currentQuestion.question_number}(${String.fromCharCode(97 + sIdx)})`;
                                        const isApproved = !!sq.is_approved;
                                        const isSubActive = activeSubQuestionIdx === sIdx;
                                        const sqMarks = sq.marks !== undefined && sq.marks !== null ? sq.marks : 2;

                                        return (
                                            <button
                                                key={sIdx}
                                                type="button"
                                                onClick={() => handleJumpToSubQuestion(sIdx)}
                                                className={`ai-subpart-pill-btn ${isSubActive ? 'active' : ''} ${isApproved ? 'approved' : ''}`}
                                                title={`Jump to Sub-Question ${sqId} (${sqMarks} Marks)`}
                                            >
                                                {isApproved && <Check size={12} />}
                                                <span>{sqId}</span>
                                                <span style={{ fontSize: '0.7rem', opacity: isSubActive ? 0.9 : 0.8 }}>({sqMarks}M)</span>
                                            </button>
                                        );
                                    })}

                                    {/* Add Another Sub-Part Button */}
                                    <button
                                        type="button"
                                        onClick={() => {
                                            handleAddSubQuestion();
                                            setTimeout(() => {
                                                const newIdx = activeSubList.length;
                                                handleJumpToSubQuestion(newIdx);
                                            }, 100);
                                        }}
                                        style={{
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            gap: '0.3rem',
                                            padding: '0.28rem 0.65rem',
                                            borderRadius: '6px',
                                            border: '1.5px dashed #6366f1',
                                            background: '#ffffff',
                                            color: '#4f46e5',
                                            fontSize: '0.76rem',
                                            fontWeight: 700,
                                            cursor: 'pointer',
                                            whiteSpace: 'nowrap',
                                            transition: 'all 0.15s ease'
                                        }}
                                        title="Add another sub-part under this question"
                                    >
                                        <Plus size={13} />
                                        <span>+ Add Sub-Part</span>
                                    </button>
                                </div>

                                {/* View Mode Toggle */}
                                <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                    <button
                                        type="button"
                                        onClick={() => setSubQuestionViewMode('SINGLE')}
                                        style={{
                                            padding: '0.22rem 0.55rem',
                                            borderRadius: '5px',
                                            fontSize: '0.72rem',
                                            fontWeight: subQuestionViewMode === 'SINGLE' ? 800 : 500,
                                            background: subQuestionViewMode === 'SINGLE' ? '#4f46e5' : '#f1f5f9',
                                            color: subQuestionViewMode === 'SINGLE' ? '#ffffff' : '#64748b',
                                            border: 'none',
                                            cursor: 'pointer'
                                        }}
                                        title="View this sub-question cleanly on its own page"
                                    >
                                        📄 Single Part View
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setSubQuestionViewMode('COMBINED')}
                                        style={{
                                            padding: '0.22rem 0.55rem',
                                            borderRadius: '5px',
                                            fontSize: '0.72rem',
                                            fontWeight: subQuestionViewMode === 'COMBINED' ? 800 : 500,
                                            background: subQuestionViewMode === 'COMBINED' ? '#4f46e5' : '#f1f5f9',
                                            color: subQuestionViewMode === 'COMBINED' ? '#ffffff' : '#64748b',
                                            border: 'none',
                                            cursor: 'pointer'
                                        }}
                                        title="View all sub-parts together in one scrollable page"
                                    >
                                        📜 View All Parts
                                    </button>
                                </div>
                            </div>
                        );
                    })()}

                    {/* 2-Panel Main Layout: Question Editor & Matched Solution */}
                    <div className={`ai-workspace-panels ${rightMinimized ? 'right-minimized' : ''}`}>

                        {/* PANEL 1: EXTRACTED QUESTION EDITOR */}
                        <div className="ai-panel">
                            <div className="ai-panel-header">
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                    <Sparkles size={17} color="#4f46e5" />
                                    <span>
                                        {currentSubQuestion && subQuestionViewMode === 'SINGLE'
                                            ? `Extracted Sub-Question ${currentSubIdentifier} (Q${currentQuestion?.question_number})`
                                            : `Extracted Question Q${currentQuestion?.question_number || ''}`}
                                    </span>
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                    {currentQuestion && (
                                        <button
                                            style={{
                                                padding: '0.3rem 0.75rem',
                                                borderRadius: '6px',
                                                fontSize: '0.8rem',
                                                fontWeight: 700,
                                                cursor: 'pointer',
                                                border: (currentSubQuestion && subQuestionViewMode === 'SINGLE' ? currentSubQuestion.is_approved : currentQuestion.is_approved) ? '1px solid #10b981' : '1px solid #cbd5e1',
                                                background: (currentSubQuestion && subQuestionViewMode === 'SINGLE' ? currentSubQuestion.is_approved : currentQuestion.is_approved) ? '#10b981' : '#ffffff',
                                                color: (currentSubQuestion && subQuestionViewMode === 'SINGLE' ? currentSubQuestion.is_approved : currentQuestion.is_approved) ? '#ffffff' : '#475569',
                                                display: 'flex', alignItems: 'center', gap: '0.35rem'
                                            }}
                                            onClick={() => {
                                                if (currentSubQuestion && subQuestionViewMode === 'SINGLE') {
                                                    handleToggleApproveSubQuestion(activeSubQuestionIdx);
                                                } else {
                                                    toggleApproveQuestion();
                                                }
                                            }}
                                        >
                                            <Check size={14} />
                                            <span>
                                                {(currentSubQuestion && subQuestionViewMode === 'SINGLE')
                                                    ? (currentSubQuestion.is_approved ? 'Approved' : 'Approve Sub-Part')
                                                    : (currentQuestion.is_approved ? 'Approved' : 'Approve Question')}
                                            </span>
                                        </button>
                                    )}
                                    {currentQuestion && (
                                        <button
                                            type="button"
                                            style={{
                                                padding: '0.3rem 0.75rem',
                                                borderRadius: '6px',
                                                fontSize: '0.8rem',
                                                fontWeight: 700,
                                                cursor: 'pointer',
                                                border: '1px solid #6366f1',
                                                background: '#eef2ff',
                                                color: '#4f46e5',
                                                display: 'flex', alignItems: 'center', gap: '0.35rem'
                                            }}
                                            onClick={() => {
                                                if (activeBatch?.id) sessionStorage.setItem('ai_import_active_batch_id', activeBatch.id);
                                                if (activeJob?.id) sessionStorage.setItem('ai_import_active_job_id', activeJob.id);

                                                navigate('/admin/questions/new', {
                                                    state: {
                                                        isFromAiImport: true,
                                                        isNewForBatch: false,
                                                        batchId: activeBatch?.id,
                                                        jobId: activeJob?.id,
                                                        questionId: currentQuestion.question_id,
                                                        prefillQuestion: {
                                                            ...currentQuestion,
                                                            source: currentQuestion.source || activeJob?.source || activeBatch?.source || 'Mock Test Paper',
                                                            year: currentQuestion.year || activeJob?.exam_year || activeBatch?.exam_year || 2026,
                                                            attempt: currentQuestion.attempt || activeJob?.exam_session || activeBatch?.exam_session || 'MAY',
                                                            paper_id: effectivePaperId,
                                                            level_id: effectiveLevelId,
                                                            suggested_chapter_id: currentQuestion.suggested_chapter_id,
                                                            suggested_topic_id: currentQuestion.suggested_topic_id,
                                                        }
                                                    }
                                                });
                                            }}
                                            title="Open and edit this question in the comprehensive manual question form"
                                        >
                                            <ExternalLink size={14} />
                                            <span>Edit in Manual Form</span>
                                        </button>
                                    )}
                                    {currentQuestion && (
                                        <button
                                            style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#ef4444' }}
                                            onClick={() => handleDeleteQuestion(currentQuestion.question_id)}
                                            title="Delete this question"
                                        >
                                            <Trash2 size={16} />
                                        </button>
                                    )}
                                </div>
                            </div>

                            <div className="ai-panel-body">
                                {currentQuestion ? (
                                    <div className="ai-question-card">
                                        {/* Duplicate Warning Alert if flagged */}
                                        {currentQuestion.is_duplicate && (
                                            <div className="ai-duplicate-alert">
                                                <div className="ai-duplicate-alert-content">
                                                    <AlertTriangle size={18} color="#dc2626" />
                                                    <div>
                                                        <strong>Potential Duplicate Detected:</strong> Matches existing live question #{currentQuestion.duplicate_match_id} ({currentQuestion.duplicate_reason || 'Similar text and marks'}).
                                                    </div>
                                                </div>
                                                <div style={{ display: 'flex', gap: '0.5rem' }}>
                                                    <button
                                                        type="button"
                                                        className="ai-tool-btn"
                                                        onClick={() => updateQuestionField('is_duplicate', false)}
                                                        title="Ignore duplicate alert and keep question"
                                                    >
                                                        Keep Anyway
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="ai-tool-btn"
                                                        style={{ color: '#dc2626', borderColor: '#fca5a5' }}
                                                        onClick={() => handleDeleteQuestion(currentQuestion.question_id)}
                                                        title="Discard duplicate question"
                                                    >
                                                        <Trash2 size={13} />
                                                        <span>Discard</span>
                                                    </button>
                                                </div>
                                            </div>
                                        )}

                                        {/* AI Question Format Analysis & Perfection Banner */}
                                        {(() => {
                                            const isCurScenario = currentQuestion.question_type === 'CASE_SCENARIO' || !!(currentQuestion.case_scenario_passage && currentQuestion.case_scenario_passage.trim().length > 0);
                                            const isCurMcq = !isCurScenario && (currentQuestion.question_type === 'MCQ' || (currentQuestion.options && currentQuestion.options.length > 0));
                                            const curFormat = isCurScenario ? 'scenario' : isCurMcq ? 'mcq' : 'descriptive';

                                            return (
                                                <div className={`ai-format-analysis-banner ${curFormat}`}>
                                                    <div className="ai-format-header-row">
                                                        <div className="ai-format-title-group">
                                                            <div className={`ai-format-icon-circle ${curFormat}`}>
                                                                {isCurMcq ? '🎯' : isCurScenario ? '📖' : '📝'}
                                                            </div>
                                                            <div>
                                                                <div className="ai-format-name">
                                                                    {isCurMcq
                                                                        ? 'AI Analysis: MCQ Model (Multiple Choice Question)'
                                                                        : isCurScenario
                                                                        ? 'AI Analysis: Integrated Case Scenario Model'
                                                                        : 'AI Analysis: Normal / Descriptive Problem Model'}
                                                                    <span className={`ai-pill-type-tag ${curFormat}`} style={{ marginLeft: '0.4rem' }}>
                                                                        {isCurMcq ? 'OBJECTIVE (A/B/C/D)' : isCurScenario ? 'CASE PASSAGE' : 'DESCRIPTIVE / PRACTICAL'}
                                                                    </span>
                                                                </div>
                                                                <p className="ai-format-subtitle">
                                                                    {isCurMcq
                                                                        ? `AI analyzed this question as an objective MCQ with ${currentQuestion.options?.length || 4} answer options and automated answer key matching.`
                                                                        : isCurScenario
                                                                        ? `AI analyzed this question as an integrated scenario with a shared case narrative premise.`
                                                                        : `AI analyzed this question as an examination accounting problem with financial statements, tables, and step-by-step marking scheme.`}
                                                                </p>
                                                            </div>
                                                        </div>

                                                        {/* Quick Model Format Switcher */}
                                                        <div className="ai-format-switch-controls">
                                                            <span style={{ fontSize: '0.72rem', fontWeight: 800, color: '#64748b' }}>MODEL TYPE:</span>
                                                            <button
                                                                type="button"
                                                                className={`ai-format-switch-btn ${isCurMcq ? 'active' : ''}`}
                                                                onClick={() => {
                                                                    if (!currentQuestion.options || currentQuestion.options.length === 0) {
                                                                        updateQuestionMultipleFields({
                                                                            question_type: 'MCQ',
                                                                            options: [
                                                                                { label: 'A', option_key: 'A', text: '', option_text: '', is_correct: true, order: 0 },
                                                                                { label: 'B', option_key: 'B', text: '', option_text: '', is_correct: false, order: 1 },
                                                                                { label: 'C', option_key: 'C', text: '', option_text: '', is_correct: false, order: 2 },
                                                                                { label: 'D', option_key: 'D', text: '', option_text: '', is_correct: false, order: 3 }
                                                                            ]
                                                                        });
                                                                    } else {
                                                                        updateQuestionField('question_type', 'MCQ');
                                                                    }
                                                                }}
                                                            >
                                                                🎯 MCQ Model
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className={`ai-format-switch-btn ${isCurScenario ? 'active' : ''}`}
                                                                onClick={() => {
                                                                    if (!currentQuestion.case_scenario_passage) {
                                                                        updateQuestionMultipleFields({
                                                                            question_type: 'CASE_SCENARIO',
                                                                            case_scenario_passage: 'Case Scenario Background:\n'
                                                                        });
                                                                    } else {
                                                                        updateQuestionField('question_type', 'CASE_SCENARIO');
                                                                    }
                                                                }}
                                                            >
                                                                📖 Case Scenario
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className={`ai-format-switch-btn ${!isCurMcq && !isCurScenario ? 'active' : ''}`}
                                                                onClick={() => {
                                                                    updateQuestionField('question_type', hasValidTables(currentQuestion.structured_table || currentQuestion.table_data) ? 'ACCOUNTING_PROBLEM' : 'NORMAL');
                                                                }}
                                                            >
                                                                📝 Normal / Problem
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>
                                            );
                                        })()}

                                        {/* Auto-Classification & Interactive Taxonomy Selectors Card (Works for AI PDF & Excel Import) */}
                                        <div className="ai-taxonomy-card">
                                            <div className="ai-taxonomy-row">
                                                <div className="ai-taxonomy-badges" style={{ flex: 1, flexWrap: 'wrap', gap: '0.5rem' }}>
                                                    <span style={{ fontSize: '0.75rem', fontWeight: 800, color: '#475569' }}>ICAI Classification:</span>

                                                    {/* Course Level Select */}
                                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                                                        <Layers size={13} color="#4f46e5" />
                                                        <select
                                                            className="ai-taxonomy-select"
                                                            value={activeQuestionLevelId || ''}
                                                            onChange={(e) => {
                                                                const val = e.target.value;
                                                                const lvlObj = (levels || []).find((l: any) => String(l.id) === String(val));
                                                                if (lvlObj) {
                                                                    updateQuestionMultipleFields({
                                                                        suggested_level_id: lvlObj.id,
                                                                        suggested_level_name: lvlObj.name,
                                                                        suggested_paper_id: null,
                                                                        suggested_paper_name: '',
                                                                        suggested_chapter_id: null,
                                                                        suggested_chapter_name: '',
                                                                        chapter_id: null,
                                                                        chapter_name: '',
                                                                        suggested_topic_id: null,
                                                                        suggested_topic_name: '',
                                                                        topic_id: null,
                                                                        topic_name: ''
                                                                    });
                                                                }
                                                            }}
                                                            style={{ maxWidth: '175px', background: '#eef2ff', color: '#3730a3', borderColor: '#c7d2fe' }}
                                                            title="Select Course Level"
                                                        >
                                                            <option value="">{(currentQuestion as any)?.suggested_level_name || (activeBatch as any)?.ca_level || (activeJob as any)?.ca_level || '-- Select Level --'}</option>
                                                            {(levels || []).map((l: any) => (
                                                                <option key={l.id} value={String(l.id)}>
                                                                    {l.name}
                                                                </option>
                                                            ))}
                                                        </select>
                                                    </div>

                                                    {/* Paper Select */}
                                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                                                        <label style={{ fontSize: '0.75rem', fontWeight: 700, color: '#4338ca' }}>Paper:</label>
                                                        <select
                                                            className="ai-taxonomy-select"
                                                            value={activeQuestionPaperId || ''}
                                                            onChange={(e) => {
                                                                const val = e.target.value;
                                                                const pObj = (workspacePapers || []).find((p: any) => String(p.id) === String(val));
                                                                if (pObj) {
                                                                    updateQuestionMultipleFields({
                                                                        suggested_paper_id: pObj.id,
                                                                        suggested_paper_name: pObj.name,
                                                                        suggested_chapter_id: null,
                                                                        suggested_chapter_name: '',
                                                                        chapter_id: null,
                                                                        chapter_name: '',
                                                                        suggested_topic_id: null,
                                                                        suggested_topic_name: '',
                                                                        topic_id: null,
                                                                        topic_name: ''
                                                                    });
                                                                }
                                                            }}
                                                            style={{ maxWidth: '215px' }}
                                                            title="Select Paper / Subject"
                                                        >
                                                            <option value="">{currentQuestion.suggested_paper_name || '-- Select Paper --'}</option>
                                                            {(workspacePapers || []).map((p: any) => (
                                                                <option key={p.id} value={String(p.id)}>
                                                                    {p.code ? `${p.code} - ${p.name}` : p.name}
                                                                </option>
                                                            ))}
                                                        </select>
                                                    </div>

                                                    {/* Chapter Select Option */}
                                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                                                        <label style={{ fontSize: '0.75rem', fontWeight: 700, color: '#3730a3', display: 'inline-flex', alignItems: 'center', gap: '0.2rem' }}>
                                                            <BookOpen size={13} />
                                                            <span>Chapter{isEditingSubTaxonomy ? ` (${currentSubIdentifier})` : ''}:</span>
                                                        </label>
                                                        <select
                                                            className="ai-taxonomy-select chapter"
                                                            value={activeTaxonomyChapterId || ''}
                                                            onChange={(e) => {
                                                                const val = e.target.value;
                                                                const ch = availableChapters.find((c: any) => String(c.id) === String(val));
                                                                const firstTopic = (ch?.topics && ch.topics.length > 0) ? ch.topics[0] : null;
                                                                const chPatch = ch ? {
                                                                    suggested_chapter_id: ch.id,
                                                                    suggested_chapter_name: ch.name,
                                                                    chapter_id: ch.id,
                                                                    chapter_name: ch.name,
                                                                    suggested_topic_id: firstTopic ? firstTopic.id : null,
                                                                    suggested_topic_name: firstTopic ? firstTopic.name : '',
                                                                    topic_id: firstTopic ? firstTopic.id : null,
                                                                    topic_name: firstTopic ? firstTopic.name : '',
                                                                    is_new_proposed_chapter: false
                                                                } : {
                                                                    suggested_chapter_id: null,
                                                                    suggested_chapter_name: '',
                                                                    chapter_id: null,
                                                                    chapter_name: '',
                                                                    suggested_topic_id: null,
                                                                    suggested_topic_name: '',
                                                                    topic_id: null,
                                                                    topic_name: ''
                                                                };
                                                                if (isEditingSubTaxonomy) {
                                                                    updateSubQuestionMultipleFields(activeSubQuestionIdx, chPatch);
                                                                } else {
                                                                    updateQuestionMultipleFields(chPatch);
                                                                }
                                                            }}
                                                            style={{ maxWidth: '240px' }}
                                                        >
                                                            <option value="">-- Select Chapter --</option>
                                                            {activeTaxonomyChapterName && !availableChapters.some((c: any) => String(c.id) === String(activeTaxonomyChapterId) || c.name?.toLowerCase() === activeTaxonomyChapterName?.toLowerCase()) && (
                                                                <option value={activeTaxonomyChapterId || 'custom'}>
                                                                    {activeTaxonomyChapterName}
                                                                </option>
                                                            )}
                                                            {availableChapters.map((ch: any) => (
                                                                <option key={ch.id} value={ch.id}>
                                                                    {ch.order ? `${ch.order}. ` : ''}{ch.name}
                                                                </option>
                                                            ))}
                                                        </select>
                                                    </div>

                                                    {/* Topic Select Option */}
                                                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                                                        <label style={{ fontSize: '0.75rem', fontWeight: 700, color: '#166534', display: 'inline-flex', alignItems: 'center', gap: '0.2rem' }}>
                                                            <Bookmark size={13} />
                                                            <span>Topic:</span>
                                                        </label>
                                                        <select
                                                            className="ai-taxonomy-select topic"
                                                            value={activeTaxonomyTopicId || ''}
                                                            onChange={(e) => {
                                                                const val = e.target.value;
                                                                const top = currentChapterTopics.find((t: any) => String(t.id) === String(val));
                                                                const topPatch = top ? {
                                                                    suggested_topic_id: top.id,
                                                                    suggested_topic_name: top.name,
                                                                    topic_id: top.id,
                                                                    topic_name: top.name
                                                                } : {
                                                                    suggested_topic_id: null,
                                                                    suggested_topic_name: '',
                                                                    topic_id: null,
                                                                    topic_name: ''
                                                                };
                                                                if (isEditingSubTaxonomy) {
                                                                    updateSubQuestionMultipleFields(activeSubQuestionIdx, topPatch);
                                                                } else {
                                                                    updateQuestionMultipleFields(topPatch);
                                                                }
                                                            }}
                                                            style={{ maxWidth: '210px' }}
                                                        >
                                                            <option value="">-- Select Topic --</option>
                                                            {activeTaxonomyTopicName && !currentChapterTopics.some((t: any) => String(t.id) === String(activeTaxonomyTopicId) || t.name?.toLowerCase() === activeTaxonomyTopicName?.toLowerCase()) && (
                                                                <option value={activeTaxonomyTopicId || 'custom'}>
                                                                    {activeTaxonomyTopicName}
                                                                </option>
                                                            )}
                                                            {currentChapterTopics.map((top: any) => (
                                                                <option key={top.id} value={top.id}>
                                                                    {top.name}
                                                                </option>
                                                            ))}
                                                        </select>
                                                    </div>

                                                    {currentQuestion.classification_confidence && (
                                                        <span className="ai-taxonomy-confidence">
                                                            🎯 {Math.round(currentQuestion.classification_confidence * 100)}% Match
                                                        </span>
                                                    )}
                                                </div>

                                                {/* Quick Add if proposed chapter is new */}
                                                {currentQuestion.is_new_proposed_chapter && currentQuestion.suggested_chapter_name && (
                                                    <button
                                                        type="button"
                                                        className="ai-tool-btn primary"
                                                        onClick={() => handleQuickAddChapter(currentQuestion.suggested_chapter_name)}
                                                        title="Add this AI-proposed chapter to the official ICAI database table"
                                                    >
                                                        <Plus size={13} />
                                                        <span>Quick Add Chapter to Master Data</span>
                                                    </button>
                                                )}
                                            </div>
                                        </div>

                                        {/* 1. Meta row: Number, Type fine-selector, Marks, Source, Attempt, Year, Difficulty */}
                                        <div className="ai-card-meta-row" style={{ marginTop: '0.75rem', flexWrap: 'wrap', gap: '0.75rem' }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                <label style={{ fontSize: '0.8rem', fontWeight: 600 }}>Q No:</label>
                                                <input
                                                    type="text"
                                                    value={currentQuestion.question_number || ''}
                                                    onChange={(e) => updateQuestionField('question_number', e.target.value)}
                                                    style={{ minWidth: '125px', width: '145px', padding: '0.25rem 0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700 }}
                                                />
                                            </div>

                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                <label style={{ fontSize: '0.8rem', fontWeight: 600 }}>Category:</label>
                                                <select
                                                    value={currentQuestion.question_type || 'NORMAL'}
                                                    onChange={(e) => updateQuestionField('question_type', e.target.value)}
                                                    style={{ padding: '0.25rem 0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.8rem', fontWeight: 600 }}
                                                >
                                                    <option value="ACCOUNTING_PROBLEM">Accounting Problem</option>
                                                    <option value="MCQ">MCQ (Multiple Choice)</option>
                                                    <option value="NORMAL">Descriptive / Practical</option>
                                                    <option value="THEORY">Theory</option>
                                                    <option value="CASE_SCENARIO">Case Scenario</option>
                                                </select>
                                            </div>

                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                <label style={{ fontSize: '0.8rem', fontWeight: 600 }}>Marks:</label>
                                                <input
                                                    type="number"
                                                    value={currentQuestion.marks || 0}
                                                    onChange={(e) => updateQuestionField('marks', parseFloat(e.target.value) || 0)}
                                                    style={{ width: '64px', padding: '0.25rem 0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontWeight: 700 }}
                                                />
                                            </div>

                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                <label style={{ fontSize: '0.78rem', fontWeight: 600, color: '#475569' }}>Difficulty:</label>
                                                <select
                                                    value={(currentQuestion.difficulty || 'MEDIUM').toUpperCase()}
                                                    onChange={(e) => updateQuestionField('difficulty', e.target.value)}
                                                    style={{ padding: '0.22rem 0.45rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.78rem', fontWeight: 600 }}
                                                >
                                                    <option value="EASY">Easy</option>
                                                    <option value="MEDIUM">Medium</option>
                                                    <option value="HARD">Hard</option>
                                                </select>
                                            </div>

                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                <label style={{ fontSize: '0.78rem', fontWeight: 600, color: '#475569' }}>Source:</label>
                                                <input
                                                    type="text"
                                                    value={currentQuestion.source || activeBatch?.source || ''}
                                                    onChange={(e) => updateQuestionField('source', e.target.value)}
                                                    placeholder="PYQ"
                                                    style={{ width: '115px', padding: '0.22rem 0.45rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.78rem', fontWeight: 600 }}
                                                />
                                            </div>

                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                <label style={{ fontSize: '0.78rem', fontWeight: 600, color: '#475569' }}>Attempt:</label>
                                                <input
                                                    type="text"
                                                    value={currentQuestion.attempt || activeBatch?.exam_session || ''}
                                                    onChange={(e) => updateQuestionField('attempt', e.target.value.toUpperCase())}
                                                    placeholder="JAN"
                                                    style={{ width: '62px', padding: '0.22rem 0.45rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.78rem', fontWeight: 600 }}
                                                />
                                            </div>

                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                <label style={{ fontSize: '0.78rem', fontWeight: 600, color: '#475569' }}>Year:</label>
                                                <input
                                                    type="text"
                                                    value={currentQuestion.year || activeBatch?.exam_year || ''}
                                                    onChange={(e) => updateQuestionField('year', e.target.value)}
                                                    placeholder="2025"
                                                    style={{ width: '64px', padding: '0.22rem 0.45rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.78rem', fontWeight: 600 }}
                                                />
                                            </div>

                                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.78rem', fontWeight: 700, color: currentQuestion.is_important ? '#b45309' : '#64748b', cursor: 'pointer' }}>
                                                <input
                                                    type="checkbox"
                                                    checked={!!currentQuestion.is_important}
                                                    onChange={(e) => updateQuestionField('is_important', e.target.checked)}
                                                />
                                                <span>★ Important</span>
                                            </label>
                                        </div>

                                        {/* 2. Three Distinct Question Types Switcher */}
                                        <div className="ai-type-segmented-control">
                                            <button
                                                type="button"
                                                className={`ai-type-pill-btn ${currentQuestion.question_type === 'CASE_SCENARIO' || !!(currentQuestion.case_scenario_passage && currentQuestion.case_scenario_passage.trim()) ? 'active scenario' : ''}`}
                                                onClick={() => {
                                                    updateQuestionField('question_type', 'CASE_SCENARIO');
                                                    if (!currentQuestion.case_scenario_passage) {
                                                        updateQuestionField('case_scenario_passage', ' ');
                                                    }
                                                }}
                                            >
                                                <BookOpen size={15} />
                                                <span>1. Case Scenario</span>
                                                {currentQuestion.case_scenario_passage?.trim() && (
                                                    <span className="ai-badge-count">{currentQuestion.case_scenario_passage.trim().split(/\s+/).length}w</span>
                                                )}
                                            </button>
                                            <button
                                                type="button"
                                                className={`ai-type-pill-btn ${currentQuestion.question_type === 'MCQ' ? 'active mcq' : ''}`}
                                                onClick={() => {
                                                    updateQuestionField('question_type', 'MCQ');
                                                    if (!(currentQuestion.options && currentQuestion.options.length)) {
                                                        updateQuestionField('options', [
                                                            { label: 'A', option_key: 'A', text: '', option_text: '', is_correct: true, order: 0 },
                                                            { label: 'B', option_key: 'B', text: '', option_text: '', is_correct: false, order: 1 },
                                                            { label: 'C', option_key: 'C', text: '', option_text: '', is_correct: false, order: 2 },
                                                            { label: 'D', option_key: 'D', text: '', option_text: '', is_correct: false, order: 3 },
                                                        ]);
                                                    }
                                                }}
                                            >
                                                <ListChecks size={15} />
                                                <span>2. MCQ Question</span>
                                                {(currentQuestion.options || []).length > 0 && (
                                                    <span className="ai-badge-count">{(currentQuestion.options || []).length} Opts</span>
                                                )}
                                            </button>
                                            <button
                                                type="button"
                                                className={`ai-type-pill-btn ${['NORMAL', 'THEORY', 'ACCOUNTING_PROBLEM'].includes(currentQuestion.question_type) && !currentQuestion.case_scenario_passage?.trim() ? 'active theory' : ''}`}
                                                onClick={() => {
                                                    updateQuestionField('question_type', currentQuestion.structured_table || currentQuestion.table_data ? 'ACCOUNTING_PROBLEM' : 'NORMAL');
                                                }}
                                            >
                                                <FileSpreadsheet size={15} />
                                                <span>3. Normal Theory / Problem</span>
                                            </button>
                                        </div>

                                        {/* 3. Real-Time Format Check Status Banner */}
                                        {(() => {
                                            const check = checkQuestionFormat(currentQuestion);
                                            return (
                                                <div className={`ai-format-check-banner ${check.status}`}>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flex: 1 }}>
                                                        {check.status === 'valid' ? (
                                                            <CheckCheck size={16} color="#16a34a" />
                                                        ) : check.status === 'warning' ? (
                                                            <AlertTriangle size={16} color="#d97706" />
                                                        ) : (
                                                            <AlertCircle size={16} color="#dc2626" />
                                                        )}
                                                        <div>
                                                            <strong style={{ fontSize: '0.8rem', display: 'block' }}>{check.label}</strong>
                                                            <span style={{ fontSize: '0.76rem', opacity: 0.9 }}>{check.message}</span>
                                                        </div>
                                                    </div>
                                                    {currentQuestion.question_type === 'MCQ' && (currentQuestion.question_text || '').search(/(?:\([A-Da-d]\)|[A-Da-d][\.\)])/) !== -1 && (
                                                        <button
                                                            type="button"
                                                            className="ai-tool-btn primary"
                                                            onClick={splitOptionsFromQuestionText}
                                                            title="Automatically extract (A), (B), (C), (D) options from question text into option boxes"
                                                        >
                                                            <Scissors size={13} />
                                                            <span>Auto-Extract Options</span>
                                                        </button>
                                                    )}
                                                </div>
                                            );
                                        })()}

                                        {/* 4. CASE SCENARIO / MAIN PASSAGE (Extracted ONCE at the top of parent question) */}
                                        {(currentQuestion.question_type === 'CASE_SCENARIO' || !!(currentQuestion.case_scenario_passage && currentQuestion.case_scenario_passage.trim())) ? (
                                            <div className="ai-scenario-box">
                                                <div className="ai-scenario-header">
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                        <BookOpen size={16} color="#7c3aed" />
                                                        <strong style={{ fontSize: '0.875rem', color: '#5b21b6' }}>
                                                            Case Scenario / Main Passage
                                                        </strong>
                                                        <span style={{ fontSize: '0.725rem', background: '#ede9fe', color: '#6d28d9', padding: '0.15rem 0.5rem', borderRadius: '4px', fontWeight: 700 }}>
                                                            {(currentQuestion.case_scenario_passage || '').trim().split(/\s+/).filter(Boolean).length} words
                                                        </span>
                                                        {currentQuestion.original_question_number && (
                                                            <span style={{ fontSize: '0.7rem', background: '#f3e8ff', color: '#7e22ce', padding: '0.1rem 0.4rem', borderRadius: '4px', fontWeight: 600 }}>
                                                                Source Q: {currentQuestion.original_question_number}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                        <button
                                                            type="button"
                                                            className="ai-tool-btn"
                                                            onClick={() => setIsScenarioCollapsed(!isScenarioCollapsed)}
                                                            title={isScenarioCollapsed ? 'Expand Case Scenario' : 'Collapse Case Scenario'}
                                                        >
                                                            {isScenarioCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                                                            <span>{isScenarioCollapsed ? 'Expand Scenario' : 'Collapse Scenario'}</span>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="ai-tool-btn"
                                                            onClick={() => updateQuestionField('case_scenario_passage', '')}
                                                            title="Clear scenario passage"
                                                            style={{ color: '#ef4444' }}
                                                        >
                                                            <Trash2 size={12} />
                                                            <span>Remove Passage</span>
                                                        </button>
                                                    </div>
                                                </div>

                                                {!isScenarioCollapsed ? (
                                                    <>
                                                        <textarea
                                                            className="ai-scenario-textarea"
                                                            rows={6}
                                                            value={currentQuestion.case_scenario_passage || ''}
                                                            onChange={(e) => updateQuestionField('case_scenario_passage', e.target.value)}
                                                            placeholder="Complete original scenario paragraph. Supports inline [TABLE]...[/TABLE] or [TABLE-1] markers..."
                                                        />
                                                        <BracketTableConvertBanner
                                                            text={currentQuestion.case_scenario_passage || ''}
                                                            onConvert={() => {
                                                                const res = parseBracketTablesFromText(
                                                                    currentQuestion.case_scenario_passage || '',
                                                                    currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data
                                                                );
                                                                if (res.error) { showToast(res.error); return; }
                                                                if (res.addedCount > 0) {
                                                                    updateQuestionMultipleFields({
                                                                        case_scenario_passage: res.cleanText,
                                                                        scenario_table_data: res.tables,
                                                                        structured_table: res.tables,
                                                                        table_data: res.tables,
                                                                    });
                                                                    showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) into Scenario Tables`);
                                                                }
                                                            }}
                                                        />
                                                        <InlineTablePreview
                                                            text={currentQuestion.case_scenario_passage || ''}
                                                            tableData={currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data}
                                                            title="Case Scenario Passage Preview (Student View)"
                                                            accent="#7c3aed"
                                                        />
                                                        {/* Preserved Scenario Tables / Numerical Figures */}
                                                        <div style={{ marginTop: '0.65rem' }}>
                                                            <AccountingTableEditor
                                                                table={currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data}
                                                                textValue={currentQuestion.case_scenario_passage || ''}
                                                                onChange={(t, nextText) => {
                                                                    updateQuestionMultipleFields({
                                                                        scenario_table_data: t,
                                                                        structured_table: t,
                                                                        table_data: t,
                                                                        ...(nextText !== undefined ? { case_scenario_passage: nextText } : {}),
                                                                    });
                                                                }}
                                                                label="Scenario Tables & Numerical Figures"
                                                            />
                                                        </div>
                                                    </>
                                                ) : (
                                                    <div
                                                        style={{ padding: '0.6rem 0.8rem', fontSize: '0.8rem', color: '#6b21a8', fontStyle: 'italic', background: '#f5f3ff', borderRadius: '6px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                                                        onClick={() => setIsScenarioCollapsed(false)}
                                                        title="Click to expand full scenario"
                                                    >
                                                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '85%' }}>
                                                            {currentQuestion.case_scenario_passage?.trim()}
                                                        </span>
                                                        <span style={{ fontSize: '0.725rem', fontWeight: 700, color: '#7c3aed' }}>[Click to Expand]</span>
                                                    </div>
                                                )}
                                            </div>
                                        ) : (
                                            /* Button to attach scenario if question needs one */
                                            <button
                                                type="button"
                                                className="ai-tool-btn"
                                                style={{ alignSelf: 'flex-start', padding: '0.35rem 0.75rem', color: '#7c3aed', borderColor: '#ddd6fe', background: '#faf5ff' }}
                                                onClick={() => updateQuestionField('case_scenario_passage', ' ')}
                                            >
                                                <Plus size={14} />
                                                <span>+ Attach Case Scenario Passage to Question {currentQuestion.question_number}</span>
                                            </button>
                                        )}

                                        {/* 5. LINKED SUB-QUESTIONS SECTION */}
                                        {(currentQuestion.subquestions || []).length > 0 ? (
                                            <div className="ai-subquestions-section">
                                                <div className="ai-subquestions-header">
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                                                        <ListChecks size={18} color="#4f46e5" />
                                                        <strong style={{ fontSize: '0.95rem', color: '#1e293b' }}>
                                                            {subQuestionViewMode === 'SINGLE' && currentSubQuestion
                                                                ? `Sub-Question ${currentSubIdentifier} of Question ${currentQuestion.question_number}`
                                                                : `Linked Sub-Questions (${(currentQuestion.subquestions || []).length})`}
                                                        </strong>
                                                        <span style={{ fontSize: '0.75rem', color: '#64748b' }}>
                                                            {subQuestionViewMode === 'SINGLE'
                                                                ? `(Part ${activeSubQuestionIdx + 1} of ${(currentQuestion.subquestions || []).length})`
                                                                : '(All sub-parts displayed on this page)'}
                                                        </span>
                                                    </div>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                        <div style={{ display: 'flex', alignItems: 'center', background: '#e0e7ff', padding: '2px', borderRadius: '6px' }}>
                                                            <button
                                                                type="button"
                                                                onClick={() => setSubQuestionViewMode('SINGLE')}
                                                                style={{
                                                                    padding: '0.2rem 0.5rem',
                                                                    borderRadius: '4px',
                                                                    fontSize: '0.72rem',
                                                                    fontWeight: subQuestionViewMode === 'SINGLE' ? 800 : 500,
                                                                    background: subQuestionViewMode === 'SINGLE' ? '#4f46e5' : 'transparent',
                                                                    color: subQuestionViewMode === 'SINGLE' ? '#ffffff' : '#4338ca',
                                                                    border: 'none',
                                                                    cursor: 'pointer'
                                                                }}
                                                            >
                                                                📄 Single Part Page
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => setSubQuestionViewMode('COMBINED')}
                                                                style={{
                                                                    padding: '0.2rem 0.5rem',
                                                                    borderRadius: '4px',
                                                                    fontSize: '0.72rem',
                                                                    fontWeight: subQuestionViewMode === 'COMBINED' ? 800 : 500,
                                                                    background: subQuestionViewMode === 'COMBINED' ? '#4f46e5' : 'transparent',
                                                                    color: subQuestionViewMode === 'COMBINED' ? '#ffffff' : '#4338ca',
                                                                    border: 'none',
                                                                    cursor: 'pointer'
                                                                }}
                                                            >
                                                                📜 View All Parts
                                                            </button>
                                                        </div>
                                                        <button
                                                            type="button"
                                                            className="ai-tool-btn primary"
                                                            onClick={handleAddSubQuestion}
                                                            title="Add a new sub-question under this parent question"
                                                        >
                                                            <Plus size={13} />
                                                            <span>Add Sub-Question</span>
                                                        </button>
                                                    </div>
                                                </div>

                                                {/* Quick Jump Bar across Sub-Questions */}
                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', padding: '0.45rem 0.65rem', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '6px', margin: '0.5rem 0 0.75rem' }}>
                                                    <span style={{ fontSize: '0.72rem', fontWeight: 800, color: '#475569', textTransform: 'uppercase' }}>Sub-Parts:</span>
                                                    {(currentQuestion.subquestions || []).map((sq: any, sIdx: number) => {
                                                        const sqId = sq.identifier || sq.sub_question_number || `${currentQuestion.question_number}(${String.fromCharCode(97 + sIdx)})`;
                                                        const isApproved = !!sq.is_approved;
                                                        const isSubActive = activeSubQuestionIdx === sIdx;
                                                        return (
                                                            <button
                                                                key={sIdx}
                                                                type="button"
                                                                onClick={() => handleJumpToSubQuestion(sIdx)}
                                                                style={{
                                                                    display: 'inline-flex',
                                                                    alignItems: 'center',
                                                                    gap: '0.25rem',
                                                                    padding: '0.22rem 0.55rem',
                                                                    borderRadius: '5px',
                                                                    border: isSubActive ? '1.5px solid #4f46e5' : isApproved ? '1px solid #86efac' : '1px solid #c7d2fe',
                                                                    background: isSubActive ? '#4f46e5' : isApproved ? '#f0fdf4' : '#eef2ff',
                                                                    color: isSubActive ? '#ffffff' : isApproved ? '#15803d' : '#4338ca',
                                                                    fontSize: '0.76rem',
                                                                    fontWeight: 700,
                                                                    cursor: 'pointer'
                                                                }}
                                                            >
                                                                {isApproved && <Check size={12} color={isSubActive ? '#ffffff' : '#16a34a'} />}
                                                                <span>{sqId}</span>
                                                                <span style={{ fontSize: '0.68rem', opacity: isSubActive ? 0.9 : 0.8, marginLeft: '0.15rem' }}>({sq.marks || 0}M)</span>
                                                            </button>
                                                        );
                                                    })}
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            handleAddSubQuestion();
                                                            setTimeout(() => {
                                                                const newIdx = (currentQuestion.subquestions || []).length;
                                                                handleJumpToSubQuestion(newIdx);
                                                            }, 100);
                                                        }}
                                                        style={{
                                                            display: 'inline-flex',
                                                            alignItems: 'center',
                                                            gap: '0.25rem',
                                                            padding: '0.22rem 0.55rem',
                                                            borderRadius: '5px',
                                                            border: '1.5px dashed #6366f1',
                                                            background: '#ffffff',
                                                            color: '#4f46e5',
                                                            fontSize: '0.74rem',
                                                            fontWeight: 700,
                                                            cursor: 'pointer'
                                                        }}
                                                    >
                                                        <Plus size={12} />
                                                        <span>Add Sub-Part</span>
                                                    </button>
                                                </div>

                                                {/* Parent Problem Background & Financial Ledger / Table (Collapsible in Single View) */}
                                                {subQuestionViewMode === 'SINGLE' && ((currentQuestion.case_scenario_passage && currentQuestion.case_scenario_passage.trim()) || 
                                                  hasValidTables(currentQuestion.structured_table || currentQuestion.table_data) || 
                                                  (currentQuestion.question_text && currentQuestion.question_text.trim() && currentQuestion.question_text.trim() !== currentSubQuestion?.question_text?.trim())) && (
                                                    <div style={{
                                                        marginBottom: '0.85rem',
                                                        border: '1px solid #c7d2fe',
                                                        borderRadius: '8px',
                                                        background: '#f8fafc',
                                                        overflow: 'hidden'
                                                    }}>
                                                        <div 
                                                            onClick={() => setIsParentStemCollapsed(!isParentStemCollapsed)}
                                                            style={{
                                                                display: 'flex',
                                                                alignItems: 'center',
                                                                justifyContent: 'space-between',
                                                                padding: '0.55rem 0.85rem',
                                                                background: '#eef2ff',
                                                                cursor: 'pointer',
                                                                userSelect: 'none'
                                                            }}
                                                        >
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                                <FileSpreadsheet size={15} color="#4f46e5" />
                                                                <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#3730a3' }}>
                                                                    Question {currentQuestion.question_number} Common Context & Problem Data
                                                                </span>
                                                                <span style={{ fontSize: '0.7rem', color: '#6366f1' }}>
                                                                    (Shared across all sub-parts)
                                                                </span>
                                                            </div>
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', color: '#4f46e5', fontSize: '0.75rem', fontWeight: 600 }}>
                                                                <span>{isParentStemCollapsed ? 'Show Details' : 'Hide'}</span>
                                                                {isParentStemCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                                                            </div>
                                                        </div>
                                                        {!isParentStemCollapsed && (
                                                            <div style={{ padding: '0.75rem 0.85rem' }}>
                                                                {currentQuestion.case_scenario_passage?.trim() && (
                                                                    <div style={{ marginBottom: '0.65rem' }}>
                                                                        <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#475569', marginBottom: '0.25rem' }}>Problem Scenario Passage:</div>
                                                                        <textarea
                                                                            className="ai-scenario-textarea"
                                                                            rows={4}
                                                                            value={currentQuestion.case_scenario_passage}
                                                                            onChange={(e) => updateQuestionField('case_scenario_passage', e.target.value)}
                                                                            style={{ width: '100%', fontSize: '0.84rem' }}
                                                                        />
                                                                        <BracketTableConvertBanner
                                                                            text={currentQuestion.case_scenario_passage || ''}
                                                                            onConvert={() => {
                                                                                const res = parseBracketTablesFromText(
                                                                                    currentQuestion.case_scenario_passage || '',
                                                                                    currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data
                                                                                );
                                                                                if (res.error) { showToast(res.error); return; }
                                                                                if (res.addedCount > 0) {
                                                                                    updateQuestionMultipleFields({
                                                                                        case_scenario_passage: res.cleanText,
                                                                                        scenario_table_data: res.tables,
                                                                                        structured_table: res.tables,
                                                                                        table_data: res.tables,
                                                                                    });
                                                                                    showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) into Scenario Tables`);
                                                                                }
                                                                            }}
                                                                        />
                                                                        <InlineTablePreview
                                                                            text={currentQuestion.case_scenario_passage || ''}
                                                                            tableData={currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data}
                                                                            title="Scenario Context Preview"
                                                                            accent="#4f46e5"
                                                                        />
                                                                    </div>
                                                                )}
                                                                {!currentQuestion.case_scenario_passage?.trim() && currentQuestion.question_text?.trim() && currentQuestion.question_text.trim() !== currentSubQuestion?.question_text?.trim() && (
                                                                    <div style={{ marginBottom: '0.65rem' }}>
                                                                        <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#475569', marginBottom: '0.25rem' }}>Problem Opening Statement:</div>
                                                                        <textarea
                                                                            className="ai-subq-textarea"
                                                                            rows={3}
                                                                            value={currentQuestion.question_text}
                                                                            onChange={(e) => updateQuestionField('question_text', e.target.value)}
                                                                            style={{ width: '100%', fontSize: '0.84rem' }}
                                                                        />
                                                                        <BracketTableConvertBanner
                                                                            text={currentQuestion.question_text || ''}
                                                                            onConvert={() => {
                                                                                const res = parseBracketTablesFromText(
                                                                                    currentQuestion.question_text || '',
                                                                                    currentQuestion.structured_table || currentQuestion.table_data
                                                                                );
                                                                                if (res.error) { showToast(res.error); return; }
                                                                                if (res.addedCount > 0) {
                                                                                    updateQuestionMultipleFields({
                                                                                        question_text: res.cleanText,
                                                                                        structured_table: res.tables,
                                                                                        table_data: res.tables,
                                                                                    });
                                                                                    showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) into Master Problem Tables`);
                                                                                }
                                                                            }}
                                                                        />
                                                                        <InlineTablePreview
                                                                            text={currentQuestion.question_text || ''}
                                                                            tableData={currentQuestion.structured_table || currentQuestion.table_data}
                                                                            title="Problem Statement Preview"
                                                                            accent="#4f46e5"
                                                                        />
                                                                    </div>
                                                                )}
                                                                {hasValidTables(currentQuestion.structured_table || currentQuestion.table_data) && (
                                                                    <div style={{ marginTop: '0.5rem' }}>
                                                                        <AccountingTableEditor
                                                                            table={currentQuestion.structured_table || currentQuestion.table_data}
                                                                            textValue={currentQuestion.case_scenario_passage?.trim() ? currentQuestion.case_scenario_passage : (currentQuestion.question_text || '')}
                                                                            onChange={(t, nextText) => {
                                                                                const updates: Record<string, any> = { structured_table: t, table_data: t };
                                                                                if (currentQuestion.case_scenario_passage?.trim()) {
                                                                                    updates.scenario_table_data = t;
                                                                                    if (nextText !== undefined) updates.case_scenario_passage = nextText;
                                                                                } else if (nextText !== undefined) {
                                                                                    updates.question_text = nextText;
                                                                                }
                                                                                updateQuestionMultipleFields(updates);
                                                                            }}
                                                                            label={`Question ${currentQuestion.question_number} Master Financial / Ledger Table`}
                                                                        />
                                                                    </div>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                )}

                                                {(() => {
                                                    const rawList = currentQuestion.subquestions || [];
                                                    const subQuestionsToRender = (subQuestionViewMode === 'SINGLE' && currentSubQuestion)
                                                        ? [{ sq: currentSubQuestion, sqIdx: activeSubQuestionIdx }]
                                                        : rawList.map((sq: any, sqIdx: number) => ({ sq, sqIdx }));

                                                    return subQuestionsToRender.map(({ sq, sqIdx }: { sq: any; sqIdx: number }) => {
                                                        const sqIdentifier = sq.identifier || sq.sub_question_number || sq.sub_number || `${currentQuestion.question_number}(${String.fromCharCode(97 + sqIdx)})`;
                                                        const isMcq = (sq.question_type === 'MCQ') || ((sq.options || []).length > 0);
                                                        const matchStatus = (sq.matching_status || (sq.matched_answer ? 'matched' : 'needs_review')).toLowerCase();
                                                        const isMatched = matchStatus === 'matched';
                                                        const isApproved = !!sq.is_approved;

                                                        return (
                                                            <div key={sqIdx} id={`subq_card_${sqIdx}`} className="ai-subquestion-card">
                                                                {/* Sub-Question Header */}
                                                                <div className="ai-subq-card-header">
                                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                                                                        <span className="ai-subq-badge">
                                                                            Sub-Question {sqIdentifier}
                                                                        </span>
                                                                        {sq.original_question_number && sq.original_question_number !== sqIdentifier && (
                                                                            <span className="ai-subq-orig-pill" title="Original Question Number in Source PDF">
                                                                                Orig: {sq.original_question_number}
                                                                            </span>
                                                                        )}
                                                                        <span className={`ai-subq-type-pill ${isMcq ? 'mcq' : 'descriptive'}`}>
                                                                            {isMcq ? 'MCQ' : 'Descriptive'}
                                                                        </span>
                                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                                                                            <span style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>Marks:</span>
                                                                            <input
                                                                                type="number"
                                                                                className="ai-subq-marks-pill"
                                                                                style={{ width: '50px', padding: '0.1rem 0.35rem' }}
                                                                                value={sq.marks || 0}
                                                                                onChange={(e) => updateSubQuestionField(sqIdx, 'marks', parseFloat(e.target.value) || 0)}
                                                                            />
                                                                        </div>
                                                                        <span className={`ai-match-status-badge ${isMatched ? 'matched' : 'needs-review'}`}>
                                                                            {isMatched ? '✓ MATCHED' : '⚠ NEEDS REVIEW'}
                                                                        </span>
                                                                    </div>

                                                                    <div className="ai-subq-actions">
                                                                        <button
                                                                            type="button"
                                                                            className={`ai-subq-approve-btn ${isApproved ? 'approved' : ''}`}
                                                                            onClick={() => handleToggleApproveSubQuestion(sqIdx)}
                                                                            title={isApproved ? 'Sub-question approved for publishing' : 'Click to approve sub-question'}
                                                                        >
                                                                            <CheckCircle2 size={13} />
                                                                            <span>{isApproved ? 'Approved' : 'Approve'}</span>
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            className="ai-subq-delete-btn"
                                                                            onClick={() => handleDeleteSubQuestion(sqIdx)}
                                                                            title="Delete this sub-question"
                                                                        >
                                                                            <Trash2 size={13} />
                                                                        </button>
                                                                    </div>
                                                                </div>

                                                                {/* Sub-Question Statement */}
                                                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                                                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                                                        <label style={{ fontSize: '0.78rem', fontWeight: 600, color: '#475569' }}>
                                                                            Sub-Question {sqIdentifier} Statement (supports [TABLE-1], [TABLE]...[/TABLE])
                                                                        </label>
                                                                        <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                                                                            {(sq.question_text || sq.sub_text || '').length} chars
                                                                        </span>
                                                                    </div>
                                                                    <textarea
                                                                        className="ai-subq-textarea"
                                                                        rows={hasValidTables(sq.structured_table || sq.table_data) ? 5 : 3}
                                                                        value={sq.question_text || sq.sub_text || ''}
                                                                        onChange={(e) => updateSubQuestionField(sqIdx, 'question_text', e.target.value)}
                                                                        placeholder={`Enter sub-question statement for ${sqIdentifier}. Supports [TABLE]...[/TABLE] blocks...`}
                                                                    />
                                                                    <BracketTableConvertBanner
                                                                        text={sq.question_text || sq.sub_text || ''}
                                                                        onConvert={() => {
                                                                            const res = parseBracketTablesFromText(
                                                                                sq.question_text || sq.sub_text || '',
                                                                                sq.structured_table || sq.table_data
                                                                            );
                                                                            if (res.error) { showToast(res.error); return; }
                                                                            if (res.addedCount > 0) {
                                                                                updateSubQuestionMultipleFields(sqIdx, {
                                                                                    question_text: res.cleanText,
                                                                                    structured_table: res.tables,
                                                                                    table_data: res.tables,
                                                                                });
                                                                                showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) for Sub-Question ${sqIdentifier}`);
                                                                            }
                                                                        }}
                                                                    />
                                                                    <InlineTablePreview
                                                                        text={sq.question_text || sq.sub_text || ''}
                                                                        tableData={sq.structured_table || sq.table_data}
                                                                        fallbackTableData={currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data}
                                                                        title={`Sub-Question ${sqIdentifier} Preview (Student View)`}
                                                                        accent="#4f46e5"
                                                                    />
                                                                </div>

                                                                {/* Sub-Question Accounting Tables (In-line & multi-table editable) */}
                                                                <div style={{ margin: '0.5rem 0' }}>
                                                                    <AccountingTableEditor
                                                                        table={sq.structured_table || sq.table_data}
                                                                        textValue={sq.question_text || sq.sub_text || ''}
                                                                        onChange={(t, nextText) => {
                                                                            updateSubQuestionMultipleFields(sqIdx, {
                                                                                structured_table: t,
                                                                                table_data: t,
                                                                                ...(nextText !== undefined ? { question_text: nextText } : {}),
                                                                            });
                                                                        }}
                                                                        label={`Sub-Question ${sqIdentifier} Financial / Ledger Table`}
                                                                    />
                                                                </div>

                                                                {/* Sub-Question MCQ Options (if MCQ) */}
                                                                {isMcq && (
                                                                    <div className="ai-subq-mcq-box">
                                                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                                                            <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#0369a1' }}>
                                                                                MCQ Options (Select the official correct option)
                                                                            </span>
                                                                            <button
                                                                                type="button"
                                                                                className="ai-tool-btn"
                                                                                style={{ fontSize: '0.72rem', padding: '0.15rem 0.45rem' }}
                                                                                onClick={() => {
                                                                                    const opts = sq.options || [];
                                                                                    const nextLabel = String.fromCharCode(65 + opts.length);
                                                                                    const newOpts = [...opts, { label: nextLabel, option_key: nextLabel, text: '', is_correct: false }];
                                                                                    updateSubQuestionField(sqIdx, 'options', newOpts);
                                                                                }}
                                                                            >
                                                                                <Plus size={11} />
                                                                                <span>Add Option</span>
                                                                            </button>
                                                                        </div>
                                                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                                                                            {(sq.options || []).map((opt: any, oIdx: number) => {
                                                                                const optLabel = opt.label || opt.option_key || String.fromCharCode(65 + oIdx);
                                                                                const optText = opt.text ?? opt.option_text ?? '';
                                                                                const isCorrect = !!opt.is_correct;
                                                                                return (
                                                                                    <div key={oIdx} className={`ai-option-item-enhanced ${isCorrect ? 'correct' : ''}`} style={{ padding: '0.35rem 0.5rem' }}>
                                                                                        <input
                                                                                            type="radio"
                                                                                            className="ai-option-radio-btn"
                                                                                            name={`subq_opt_${sqIdx}_${currentQuestion.question_id}`}
                                                                                            checked={isCorrect}
                                                                                            onChange={() => updateSubQuestionCorrectOption(sqIdx, oIdx)}
                                                                                            title={`Mark Option ${optLabel} as official correct answer`}
                                                                                        />
                                                                                        <div className="ai-option-badge-label" style={{ width: '22px', height: '22px', fontSize: '0.75rem' }}>
                                                                                            {optLabel}
                                                                                        </div>
                                                                                        <input
                                                                                            type="text"
                                                                                            className="ai-option-text-input"
                                                                                            value={optText}
                                                                                            onChange={(e) => updateSubQuestionOption(sqIdx, oIdx, e.target.value)}
                                                                                            placeholder={`Option ${optLabel} statement text`}
                                                                                            style={{ fontSize: '0.82rem', padding: '0.25rem 0.45rem' }}
                                                                                        />
                                                                                        {isCorrect && (
                                                                                            <span style={{ fontSize: '0.68rem', fontWeight: 800, background: '#10b981', color: '#fff', padding: '0.1rem 0.35rem', borderRadius: '4px' }}>
                                                                                                Correct ✓
                                                                                            </span>
                                                                                        )}
                                                                                        {(sq.options || []).length > 2 && (
                                                                                            <button
                                                                                                type="button"
                                                                                                className="ai-option-delete-btn"
                                                                                                onClick={() => {
                                                                                                    const newOpts = sq.options.filter((_: any, idx: number) => idx !== oIdx);
                                                                                                    updateSubQuestionField(sqIdx, 'options', newOpts);
                                                                                                }}
                                                                                                title={`Delete option ${optLabel}`}
                                                                                            >
                                                                                                <Trash2 size={12} />
                                                                                            </button>
                                                                                        )}
                                                                                    </div>
                                                                                );
                                                                            })}
                                                                        </div>
                                                                    </div>
                                                                )}

                                                                {/* Suggested Answer directly below each Sub-Question */}
                                                                <div className="ai-subq-answer-card">
                                                                    <div className="ai-subq-answer-header">
                                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                                            <CheckCircle2 size={15} color="#15803d" />
                                                                            <strong style={{ fontSize: '0.82rem', color: '#166534' }}>
                                                                                Suggested Answer {sqIdentifier}
                                                                            </strong>
                                                                            {sq.matched_answer?.confidence_score !== undefined && (
                                                                                <span className={`ai-confidence-pill ${(sq.matched_answer?.confidence_score || 0) >= 0.8 ? 'ai-confidence-high' : 'ai-confidence-low'}`} style={{ fontSize: '0.68rem', padding: '0.1rem 0.4rem' }}>
                                                                                    {Math.round((sq.matched_answer?.confidence_score || 0) * 100)}% Match
                                                                                </span>
                                                                            )}
                                                                        </div>
                                                                        {sq.matched_answer?.answer_source_document && (
                                                                            <span style={{ fontSize: '0.7rem', color: '#166534', opacity: 0.85 }}>
                                                                                Source: {sq.matched_answer.answer_source_document}
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                                                                        <label style={{ fontSize: '0.72rem', fontWeight: 600, color: '#166534' }}>
                                                                            {isMcq ? 'Official Option & Solution' : 'Suggested Answer Content (supports [TABLE-1], [TABLE]...[/TABLE])'}
                                                                        </label>
                                                                        <textarea
                                                                            className="ai-subq-ans-textarea"
                                                                            rows={isMcq ? 2 : (hasValidTables(sq.matched_answer?.structured_table || sq.matched_answer?.answer_table_data) ? 6 : 4)}
                                                                            value={sq.matched_answer?.solution_text || sq.matched_answer?.answer_text || ''}
                                                                            onChange={(e) => updateSubQuestionAnswerField(sqIdx, 'solution_text', e.target.value)}
                                                                            placeholder={`Suggested official answer for Sub-Question ${sqIdentifier}...`}
                                                                        />
                                                                        <BracketTableConvertBanner
                                                                            text={sq.matched_answer?.solution_text || sq.matched_answer?.answer_text || ''}
                                                                            onConvert={() => {
                                                                                const curAnsText = sq.matched_answer?.solution_text || sq.matched_answer?.answer_text || '';
                                                                                const res = parseBracketTablesFromText(
                                                                                    curAnsText,
                                                                                    sq.matched_answer?.structured_table || sq.matched_answer?.answer_table_data
                                                                                );
                                                                                if (res.error) { showToast(res.error); return; }
                                                                                if (res.addedCount > 0) {
                                                                                    updateSubQuestionAnswerMultipleFields(sqIdx, {
                                                                                        solution_text: res.cleanText,
                                                                                        structured_table: res.tables,
                                                                                        answer_table_data: res.tables,
                                                                                    });
                                                                                    showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) in Answer ${sqIdentifier}`);
                                                                                }
                                                                            }}
                                                                        />
                                                                        <InlineTablePreview
                                                                            text={sq.matched_answer?.solution_text || sq.matched_answer?.answer_text || ''}
                                                                            tableData={sq.matched_answer?.structured_table || sq.matched_answer?.answer_table_data || sq.matched_answer?.table_data}
                                                                            fallbackTableData={hasValidTables(sq.official_answer?.structured_table || sq.official_answer?.answer_table_data) ? (sq.official_answer?.structured_table || sq.official_answer?.answer_table_data) : (hasValidTables(sq.structured_table || sq.table_data) ? (sq.structured_table || sq.table_data) : (currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data))}
                                                                            title={`Suggested Answer ${sqIdentifier} Preview (Student View)`}
                                                                            accent="#15803d"
                                                                        />
                                                                    </div>
                                                                    {!isMcq && (
                                                                        <div style={{ marginTop: '0.4rem' }}>
                                                                            <AccountingTableEditor
                                                                                table={sq.matched_answer?.structured_table || sq.matched_answer?.answer_table_data}
                                                                                textValue={sq.matched_answer?.solution_text || sq.matched_answer?.answer_text || ''}
                                                                                onChange={(t, nextText) => {
                                                                                    updateSubQuestionAnswerMultipleFields(sqIdx, {
                                                                                        structured_table: t,
                                                                                        answer_table_data: t,
                                                                                        ...(nextText !== undefined ? { solution_text: nextText } : {}),
                                                                                    });
                                                                                }}
                                                                                label={`Sub-Question ${sqIdentifier} Solution Tables`}
                                                                            />
                                                                        </div>
                                                                    )}
                                                                    {!isMcq && (
                                                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                                                                            <label style={{ fontSize: '0.72rem', fontWeight: 600, color: '#166534' }}>Working Notes & Step Calculations</label>
                                                                            <textarea
                                                                                className="ai-subq-ans-textarea"
                                                                                rows={2}
                                                                                value={sq.matched_answer?.working_notes || ''}
                                                                                onChange={(e) => updateSubQuestionAnswerField(sqIdx, 'working_notes', e.target.value)}
                                                                                placeholder="ICAI step-marking notes, statutory references, or workings..."
                                                                            />
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        );
                                                    });
                                                })()}

                                                {/* Navigation Bar between Sub-Parts in Single View */}
                                                {subQuestionViewMode === 'SINGLE' && (currentQuestion.subquestions || []).length > 1 && (
                                                    <div style={{
                                                        display: 'flex',
                                                        alignItems: 'center',
                                                        justifyContent: 'space-between',
                                                        marginTop: '1rem',
                                                        padding: '0.75rem 1rem',
                                                        background: '#f8fafc',
                                                        border: '1px solid #e2e8f0',
                                                        borderRadius: '8px'
                                                    }}>
                                                        <button
                                                            type="button"
                                                            disabled={activeSubQuestionIdx <= 0}
                                                            onClick={() => handleJumpToSubQuestion(activeSubQuestionIdx - 1)}
                                                            style={{
                                                                display: 'inline-flex',
                                                                alignItems: 'center',
                                                                gap: '0.35rem',
                                                                padding: '0.35rem 0.75rem',
                                                                borderRadius: '6px',
                                                                border: '1px solid #cbd5e1',
                                                                background: activeSubQuestionIdx <= 0 ? '#f1f5f9' : '#ffffff',
                                                                color: activeSubQuestionIdx <= 0 ? '#94a3b8' : '#334155',
                                                                fontSize: '0.8rem',
                                                                fontWeight: 600,
                                                                cursor: activeSubQuestionIdx <= 0 ? 'not-allowed' : 'pointer'
                                                            }}
                                                        >
                                                            <ChevronLeft size={15} />
                                                            <span>Previous Part</span>
                                                        </button>

                                                        <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#475569' }}>
                                                            Part {activeSubQuestionIdx + 1} of {(currentQuestion.subquestions || []).length} ({currentSubIdentifier})
                                                        </span>

                                                        <button
                                                            type="button"
                                                            disabled={activeSubQuestionIdx >= (currentQuestion.subquestions || []).length - 1}
                                                            onClick={() => handleJumpToSubQuestion(activeSubQuestionIdx + 1)}
                                                            style={{
                                                                display: 'inline-flex',
                                                                alignItems: 'center',
                                                                gap: '0.35rem',
                                                                padding: '0.35rem 0.75rem',
                                                                borderRadius: '6px',
                                                                border: '1px solid #cbd5e1',
                                                                background: activeSubQuestionIdx >= (currentQuestion.subquestions || []).length - 1 ? '#f1f5f9' : '#ffffff',
                                                                color: activeSubQuestionIdx >= (currentQuestion.subquestions || []).length - 1 ? '#94a3b8' : '#334155',
                                                                fontSize: '0.8rem',
                                                                fontWeight: 600,
                                                                cursor: activeSubQuestionIdx >= (currentQuestion.subquestions || []).length - 1 ? 'not-allowed' : 'pointer'
                                                            }}
                                                        >
                                                            <span>Next Part</span>
                                                            <ChevronRight size={15} />
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        ) : (
                                            /* STANDALONE QUESTION (NO SUB-QUESTIONS) */
                                            <>
                                                {/* Convert to Sub-Questions Quick Action Card */}
                                                <div style={{
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    justifyContent: 'space-between',
                                                    padding: '0.65rem 0.95rem',
                                                    background: '#f8fafc',
                                                    border: '1.5px dashed #c7d2fe',
                                                    borderRadius: '8px',
                                                    marginBottom: '0.75rem',
                                                    flexWrap: 'wrap',
                                                    gap: '0.5rem'
                                                }}>
                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                        <ListChecks size={18} color="#4f46e5" />
                                                        <div>
                                                            <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#1e293b' }}>
                                                                Multi-Part Question? Add Sub-Questions
                                                            </div>
                                                            <div style={{ fontSize: '0.73rem', color: '#64748b' }}>
                                                                Convert into sub-parts like {currentQuestion?.question_number}(a), {currentQuestion?.question_number}(b) with separate statements, tables, and answers.
                                                            </div>
                                                        </div>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        onClick={handleAddSubQuestion}
                                                        style={{
                                                            display: 'inline-flex',
                                                            alignItems: 'center',
                                                            gap: '0.35rem',
                                                            padding: '0.35rem 0.85rem',
                                                            borderRadius: '6px',
                                                            border: '1px solid #6366f1',
                                                            background: '#4f46e5',
                                                            color: '#ffffff',
                                                            fontSize: '0.78rem',
                                                            fontWeight: 700,
                                                            cursor: 'pointer',
                                                            boxShadow: '0 1px 3px rgba(79, 70, 229, 0.3)'
                                                        }}
                                                    >
                                                        <Plus size={14} />
                                                        <span>+ Add Sub-Question {currentQuestion?.question_number}(a)</span>
                                                    </button>
                                                </div>

                                                {/* Main Question Stem / Unified Question Statement */}
                                                {(() => {
                                                    const hasQTables = hasValidTables(currentQuestion.structured_table || currentQuestion.table_data);
                                                    const previewText = isInlineMode
                                                        ? stemText
                                                        : `${stemText}${postText ? `\n\n${postText}` : ''}`;
                                                    return (
                                                        <>
                                                            <div className="ai-form-group">
                                                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                                                    <label className="ai-form-label" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', color: '#1e293b' }}>
                                                                        <FileText size={14} color="#4f46e5" />
                                                                        <span>
                                                                            {hasQTables && !isInlineMode
                                                                                ? 'Question Stem / Introductory Statement (Above Table)'
                                                                                : 'Question Text (supports [TABLE-1], [TABLE-2] & [TABLE]...[/TABLE])'}
                                                                        </span>
                                                                    </label>
                                                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                                        <button
                                                                            type="button"
                                                                            className="ai-tool-btn"
                                                                            style={{ fontSize: '0.725rem', padding: '0.15rem 0.45rem' }}
                                                                            onClick={handleAddSubQuestion}
                                                                            title="Add sub-questions (e.g. 1(a), 1(b)) under this question"
                                                                        >
                                                                            <Plus size={11} />
                                                                            <span>Add Sub-Question</span>
                                                                        </button>
                                                                        <span style={{ fontSize: '0.725rem', color: '#64748b' }}>
                                                                            {(stemText || '').length} characters
                                                                        </span>
                                                                    </div>
                                                                </div>
                                                                <textarea
                                                                    rows={hasQTables ? (isInlineMode ? 6 : 3) : 5}
                                                                    value={stemText}
                                                                    onChange={(e) => handleStemChange(e.target.value)}
                                                                    placeholder="Enter question text. Paste [TABLE]...\n[/TABLE] or place [TABLE-1], [TABLE-2] inline where tables should render..."
                                                                    style={{ width: '100%', padding: '0.6rem', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '0.9rem', lineHeight: '1.4', outline: 'none' }}
                                                                />
                                                                <BracketTableConvertBanner
                                                                    text={stemText}
                                                                    onConvert={() => {
                                                                        const res = parseBracketTablesFromText(
                                                                            stemText,
                                                                            currentQuestion.structured_table || currentQuestion.table_data
                                                                        );
                                                                        if (res.error) { showToast(res.error); return; }
                                                                        if (res.addedCount > 0) {
                                                                            updateQuestionMultipleFields({
                                                                                question_text: res.cleanText,
                                                                                structured_table: res.tables,
                                                                                table_data: res.tables,
                                                                            });
                                                                            showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) into Question Tables`);
                                                                        }
                                                                    }}
                                                                />
                                                                <InlineTablePreview
                                                                    text={previewText}
                                                                    tableData={currentQuestion.structured_table || currentQuestion.table_data}
                                                                    fallbackTableData={currentQuestion.scenario_table_data}
                                                                    title="Question Formatted Preview (Student View)"
                                                                    accent="#4f46e5"
                                                                />
                                                            </div>

                                                            {/* Financial / Accounting Tables (Supports 1 or multiple inline tables) */}
                                                            <div style={{ margin: '0.65rem 0' }}>
                                                                <AccountingTableEditor
                                                                    table={currentQuestion.structured_table || currentQuestion.table_data}
                                                                    textValue={stemText}
                                                                    onChange={(t, nextText) => {
                                                                        updateQuestionMultipleFields({
                                                                            structured_table: t,
                                                                            table_data: t,
                                                                            ...(nextText !== undefined ? { question_text: nextText } : {}),
                                                                        });
                                                                    }}
                                                                    label="Question Financial / Accounting Tables"
                                                                />
                                                            </div>

                                                            {/* Requirements & Additional Instructions (Legacy Split Mode) */}
                                                            {!isInlineMode && hasQTables && (
                                                                <div className="ai-form-group" style={{ marginTop: '0.65rem' }}>
                                                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                                                                        <label className="ai-form-label" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', color: '#0f766e' }}>
                                                                            <ListChecks size={14} color="#0f766e" />
                                                                            <span>Requirements & Calculations (Following Table)</span>
                                                                        </label>
                                                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                                            <span style={{ fontSize: '0.725rem', color: '#64748b' }}>
                                                                                {(postText || '').length} characters
                                                                            </span>
                                                                        </div>
                                                                    </div>
                                                                    <textarea
                                                                        rows={3}
                                                                        value={postText}
                                                                        onChange={(e) => handlePostChange(e.target.value)}
                                                                        placeholder="Discounted rates, additional instructions, or specific questions to ascertain/calculate..."
                                                                        style={{ width: '100%', padding: '0.6rem', borderRadius: '8px', border: '1px solid #99f6e4', background: '#f0fdfa', fontSize: '0.9rem', lineHeight: '1.4', outline: 'none' }}
                                                                    />
                                                                </div>
                                                            )}
                                                        </>
                                                    );
                                                })()}

                                                {/* MCQ Options Suite */}
                                                {currentQuestion.question_type === 'MCQ' && (
                                                    <div className="ai-mcq-container">
                                                        <div className="ai-mcq-header">
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                                <ListChecks size={16} color="#0284c7" />
                                                                <strong style={{ fontSize: '0.875rem', color: '#0369a1' }}>
                                                                    MCQ Options (Select the official correct option)
                                                                </strong>
                                                            </div>
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                                <button
                                                                    type="button"
                                                                    className="ai-tool-btn"
                                                                    onClick={splitOptionsFromQuestionText}
                                                                    title="Extract options if text contains (A)... (B)... (C)... (D)..."
                                                                >
                                                                    <Scissors size={13} />
                                                                    <span>Split Options from Text</span>
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    className="ai-tool-btn primary"
                                                                    onClick={handleAddOption}
                                                                    title="Add another option (e.g. Option E)"
                                                                >
                                                                    <Plus size={13} />
                                                                    <span>Add Option</span>
                                                                </button>
                                                            </div>
                                                        </div>

                                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                                                            {(currentQuestion.options || []).map((opt: any, oIdx: number) => {
                                                                const optText = opt.text ?? opt.option_text ?? '';
                                                                const optLabel = opt.label || opt.option_key || String.fromCharCode(65 + oIdx);
                                                                const isSelected = !!opt.is_correct;
                                                                return (
                                                                    <div key={oIdx} className={`ai-option-item-enhanced ${isSelected ? 'correct' : ''}`}>
                                                                        <input
                                                                            type="radio"
                                                                            className="ai-option-radio-btn"
                                                                            name={`opt_correct_${currentQuestion.question_id}`}
                                                                            checked={isSelected}
                                                                            onChange={() => {
                                                                                const optList = (currentQuestion.options || []).map((o: any, idx: number) => ({
                                                                                    ...o,
                                                                                    is_correct: idx === oIdx
                                                                                }));
                                                                                updateQuestionField('options', optList);
                                                                            }}
                                                                            title={`Select Option ${optLabel} as official correct answer`}
                                                                        />
                                                                        <div className="ai-option-badge-label">{optLabel}</div>
                                                                        <input
                                                                            type="text"
                                                                            className="ai-option-text-input"
                                                                            value={optText}
                                                                            onChange={(e) => {
                                                                                const optList = [...currentQuestion.options];
                                                                                optList[oIdx] = {
                                                                                    ...optList[oIdx],
                                                                                    text: e.target.value,
                                                                                    option_text: e.target.value
                                                                                };
                                                                                updateQuestionField('options', optList);
                                                                            }}
                                                                            placeholder={`Option ${optLabel} statement text`}
                                                                        />
                                                                        {isSelected && (
                                                                            <span style={{ fontSize: '0.725rem', fontWeight: 800, background: '#10b981', color: '#ffffff', padding: '0.15rem 0.45rem', borderRadius: '4px' }}>
                                                                                Correct Answer ✓
                                                                            </span>
                                                                        )}
                                                                        {(currentQuestion.options || []).length > 2 && (
                                                                            <button
                                                                                type="button"
                                                                                className="ai-option-delete-btn"
                                                                                onClick={() => handleRemoveOption(oIdx)}
                                                                                title={`Delete option ${optLabel}`}
                                                                            >
                                                                                <Trash2 size={14} />
                                                                            </button>
                                                                        )}
                                                                    </div>
                                                                );
                                                            })}
                                                        </div>
                                                    </div>
                                                )}

                                                {/* Suggested Solution & Working Notes for Standalone Descriptive / Accounting Problem */}
                                                {currentQuestion.question_type !== 'MCQ' && (
                                                    <div className="ai-subq-answer-card" style={{ marginTop: '0.85rem' }}>
                                                        <div className="ai-subq-answer-header">
                                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                                                                <CheckCircle2 size={16} color="#15803d" />
                                                                <strong style={{ fontSize: '0.875rem', color: '#166534' }}>
                                                                    Suggested Answer & Model Solution (Question {currentQuestion.question_number})
                                                                </strong>
                                                                {currentQuestion.matched_answer?.confidence_score !== undefined && (
                                                                    <span className={`ai-confidence-pill ${(currentQuestion.matched_answer?.confidence_score || 0) >= 0.8 ? 'ai-confidence-high' : 'ai-confidence-low'}`} style={{ fontSize: '0.68rem', padding: '0.1rem 0.4rem' }}>
                                                                        {Math.round((currentQuestion.matched_answer?.confidence_score || 0) * 100)}% Match
                                                                    </span>
                                                                )}
                                                            </div>
                                                            {currentQuestion.matched_answer?.answer_source_document && (
                                                                <span style={{ fontSize: '0.7rem', color: '#166534', opacity: 0.85 }}>
                                                                    Source: {currentQuestion.matched_answer.answer_source_document}
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', marginTop: '0.4rem' }}>
                                                            <label style={{ fontSize: '0.75rem', fontWeight: 600, color: '#166534' }}>
                                                                Suggested Answer Content / Solution (supports [TABLE-1], [TABLE]...[/TABLE])
                                                            </label>
                                                            <textarea
                                                                className="ai-subq-ans-textarea"
                                                                rows={hasValidTables(currentQuestion.matched_answer?.structured_table || currentQuestion.matched_answer?.answer_table_data) ? 8 : 6}
                                                                value={currentQuestion.matched_answer?.solution_text || currentQuestion.matched_answer?.answer_text || ''}
                                                                onChange={(e) => {
                                                                    const ma = {
                                                                        ...(currentQuestion.matched_answer || {}),
                                                                        solution_text: e.target.value,
                                                                        answer_text: e.target.value
                                                                    };
                                                                    updateQuestionField('matched_answer', ma);
                                                                }}
                                                                placeholder={`Official suggested solution for Question ${currentQuestion.question_number}...`}
                                                            />
                                                            <BracketTableConvertBanner
                                                                text={currentQuestion.matched_answer?.solution_text || currentQuestion.matched_answer?.answer_text || ''}
                                                                onConvert={() => {
                                                                    const curText = currentQuestion.matched_answer?.solution_text || currentQuestion.matched_answer?.answer_text || '';
                                                                    const res = parseBracketTablesFromText(
                                                                        curText,
                                                                        currentQuestion.matched_answer?.structured_table || currentQuestion.matched_answer?.answer_table_data
                                                                    );
                                                                    if (res.error) { showToast(res.error); return; }
                                                                    if (res.addedCount > 0) {
                                                                        const ma = {
                                                                            ...(currentQuestion.matched_answer || {}),
                                                                            solution_text: res.cleanText,
                                                                            answer_text: res.cleanText,
                                                                            structured_table: res.tables,
                                                                            answer_table_data: res.tables
                                                                        };
                                                                        updateQuestionField('matched_answer', ma);
                                                                        showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) in Solution`);
                                                                    }
                                                                }}
                                                            />
                                                            <InlineTablePreview
                                                                text={currentQuestion.matched_answer?.solution_text || currentQuestion.matched_answer?.answer_text || ''}
                                                                tableData={currentQuestion.matched_answer?.structured_table || currentQuestion.matched_answer?.answer_table_data || currentQuestion.matched_answer?.table_data}
                                                                fallbackTableData={currentQuestion.official_answer?.structured_table || currentQuestion.official_answer?.answer_table_data || currentQuestion.structured_table || currentQuestion.table_data || currentQuestion.scenario_table_data}
                                                                title={`Question ${currentQuestion.question_number} Solution Preview (Student View)`}
                                                                accent="#15803d"
                                                            />
                                                        </div>
                                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', marginTop: '0.5rem' }}>
                                                            <label style={{ fontSize: '0.75rem', fontWeight: 600, color: '#166534' }}>
                                                                Working Notes & Step Calculations
                                                            </label>
                                                            <textarea
                                                                className="ai-subq-ans-textarea"
                                                                rows={3}
                                                                value={currentQuestion.matched_answer?.working_notes || ''}
                                                                onChange={(e) => {
                                                                    const ma = {
                                                                        ...(currentQuestion.matched_answer || {}),
                                                                        working_notes: e.target.value
                                                                    };
                                                                    updateQuestionField('matched_answer', ma);
                                                                }}
                                                                placeholder="Working notes, journal entries, reference formulas, or schedules..."
                                                            />
                                                        </div>
                                                        <div style={{ marginTop: '0.65rem' }}>
                                                            <AccountingTableEditor
                                                                table={currentQuestion.matched_answer?.structured_table || currentQuestion.matched_answer?.answer_table_data}
                                                                textValue={currentQuestion.matched_answer?.solution_text || currentQuestion.matched_answer?.answer_text || ''}
                                                                onChange={(t, nextText) => {
                                                                    const curText = currentQuestion.matched_answer?.solution_text || currentQuestion.matched_answer?.answer_text || '';
                                                                    const ma = {
                                                                        ...(currentQuestion.matched_answer || {}),
                                                                        structured_table: t,
                                                                        answer_table_data: t,
                                                                        ...(nextText !== undefined ? { solution_text: nextText, answer_text: nextText } : { solution_text: curText, answer_text: curText })
                                                                    };
                                                                    updateQuestionField('matched_answer', ma);
                                                                }}
                                                                label={`Question ${currentQuestion.question_number} Solution Accounting Tables`}
                                                            />
                                                        </div>
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </div>
                                ) : (
                                    <div style={{ textAlign: 'center', padding: '3rem', color: '#64748b' }}>
                                        No question selected.
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* PANEL 3: MATCHED SOLUTION & WORKING NOTES */}
                        <div className={`ai-panel ${rightMinimized ? 'minimized' : ''}`}>
                            <div className="ai-panel-header">
                                {!rightMinimized && (
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                        <CheckCircle2 size={17} color="#10b981" />
                                        <span>Matched Solution</span>
                                    </div>
                                )}
                                <button
                                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#64748b' }}
                                    onClick={() => setRightMinimized(!rightMinimized)}
                                    title={rightMinimized ? 'Expand Solution Panel' : 'Minimize Solution Panel'}
                                >
                                    {rightMinimized ? <Maximize2 size={16} /> : <Minimize2 size={16} />}
                                </button>
                            </div>

                            {!rightMinimized && currentQuestion && (() => {
                                const isSingleSub = subQuestionViewMode === 'SINGLE' && !!currentSubQuestion;
                                const activeAns = isSingleSub
                                    ? (currentSubQuestion.matched_answer || {})
                                    : (currentQuestion.matched_answer || {});

                                const ansConfidence = activeAns.confidence_score !== undefined
                                    ? activeAns.confidence_score
                                    : (activeAns.solution_text || activeAns.answer_text ? 0.95 : 0.0);

                                const ansHeading = isSingleSub
                                    ? (activeAns.answer_question_number
                                        ? `Answer to ${activeAns.answer_question_number}`
                                        : `Answer for Sub-Part ${currentSubIdentifier}`)
                                    : (currentQuestion.matched_answer?.answer_question_number
                                        ? `Answer to Q${currentQuestion.matched_answer.answer_question_number}`
                                        : 'Unmatched');

                                return (
                                    <>
                                        {/* Match Confidence & Manual Override */}
                                        <div style={{ padding: '0.85rem 1.25rem', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                                <span className={`ai-confidence-pill ${ansConfidence >= 0.8
                                                        ? 'ai-confidence-high'
                                                        : ansConfidence >= 0.5
                                                            ? 'ai-confidence-medium'
                                                            : 'ai-confidence-low'
                                                    }`}>
                                                    {Math.round(ansConfidence * 100)}% Match
                                                </span>
                                                <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#475569' }}>
                                                    {ansHeading}
                                                </span>
                                            </div>

                                            {/* Re-match selector */}
                                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                                                <label style={{ fontSize: '0.75rem', color: '#64748b' }}>Remap:</label>
                                                <select
                                                    style={{ fontSize: '0.75rem', padding: '0.2rem 0.4rem', borderRadius: '4px', border: '1px solid #cbd5e1' }}
                                                    value={activeAns.answer_question_number || ''}
                                                    onChange={(e) => handleOverrideMatch(e.target.value, isSingleSub ? activeSubQuestionIdx : undefined)}
                                                >
                                                    <option value="">(None)</option>
                                                    {allAnswersList.map((ans: any, aIdx: number) => {
                                                        const qNum = ans.question_number || '';
                                                        const subId = ans.sub_identifier || '';
                                                        const label = `Answer Q${qNum}${subId ? ` (${subId})` : ''}`;
                                                        const valKey = subId ? `${qNum}${subId}` : qNum;
                                                        return (
                                                            <option key={ans.answer_id || aIdx} value={valKey}>
                                                                {label}
                                                            </option>
                                                        );
                                                    })}
                                                </select>
                                            </div>
                                        </div>

                                        {/* Solution Tabs */}
                                        <div className="ai-solution-tabs">
                                            <button
                                                className={`ai-solution-tab ${solutionTab === 'OFFICIAL' ? 'active' : ''}`}
                                                onClick={() => setSolutionTab('OFFICIAL')}
                                            >
                                                Official Answer
                                            </button>
                                            <button
                                                className={`ai-solution-tab ${solutionTab === 'WORKING_NOTES' ? 'active' : ''}`}
                                                onClick={() => setSolutionTab('WORKING_NOTES')}
                                            >
                                                Working Notes
                                            </button>
                                            <button
                                                className={`ai-solution-tab ${solutionTab === 'AI_EXPLANATION' ? 'active' : ''}`}
                                                onClick={() => setSolutionTab('AI_EXPLANATION')}
                                            >
                                                AI Explanation
                                            </button>
                                        </div>

                                        <div className="ai-panel-body">
                                            {/* Tab 1: Official Solution */}
                                            {solutionTab === 'OFFICIAL' && (
                                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                                                    <div className="ai-form-group">
                                                        <label className="ai-form-label">
                                                            {isSingleSub ? `Solution Text & Journal Entries (Sub-Question ${currentSubIdentifier})` : 'Solution Text & Journal Entries'}
                                                        </label>
                                                        <textarea
                                                            rows={10}
                                                            value={activeAns.solution_text || activeAns.answer_text || ''}
                                                            onChange={(e) => {
                                                                if (isSingleSub) {
                                                                    updateSubQuestionAnswerField(activeSubQuestionIdx, 'solution_text', e.target.value);
                                                                } else {
                                                                    const ma = { ...currentQuestion.matched_answer, solution_text: e.target.value, answer_text: e.target.value };
                                                                    updateQuestionField('matched_answer', ma);
                                                                }
                                                            }}
                                                            style={{ width: '100%', padding: '0.6rem', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '0.85rem', lineHeight: '1.45', outline: 'none' }}
                                                        />
                                                        <BracketTableConvertBanner
                                                            text={activeAns.solution_text || activeAns.answer_text || ''}
                                                            onConvert={() => {
                                                                const curText = activeAns.solution_text || activeAns.answer_text || '';
                                                                const res = parseBracketTablesFromText(
                                                                    curText,
                                                                    activeAns.structured_table || activeAns.answer_table_data
                                                                );
                                                                if (res.error) { showToast(res.error); return; }
                                                                if (res.addedCount > 0) {
                                                                    if (isSingleSub) {
                                                                        updateSubQuestionAnswerMultipleFields(activeSubQuestionIdx, {
                                                                            solution_text: res.cleanText,
                                                                            structured_table: res.tables,
                                                                            answer_table_data: res.tables,
                                                                        });
                                                                    } else {
                                                                        const ma = {
                                                                            ...currentQuestion.matched_answer,
                                                                            solution_text: res.cleanText,
                                                                            answer_text: res.cleanText,
                                                                            structured_table: res.tables,
                                                                            answer_table_data: res.tables,
                                                                        };
                                                                        updateQuestionField('matched_answer', ma);
                                                                    }
                                                                    showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) into Solution Tables`);
                                                                }
                                                            }}
                                                        />
                                                        <InlineTablePreview
                                                            text={activeAns.solution_text || activeAns.answer_text || ''}
                                                            tableData={activeAns.structured_table || activeAns.answer_table_data || activeAns.table_data}
                                                            fallbackTableData={(isSingleSub && hasValidTables(currentSubQuestion?.structured_table || currentSubQuestion?.table_data)) ? (currentSubQuestion?.structured_table || currentSubQuestion?.table_data) : (currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data)}
                                                            title={isSingleSub ? `Sub-Question ${currentSubIdentifier} Solution Preview` : 'Official Solution Preview (Student View)'}
                                                            accent="#10b981"
                                                        />
                                                    </div>

                                                    {/* Official Solution Financial / Ledger Tables */}
                                                    <AccountingTableEditor
                                                        table={activeAns.structured_table || activeAns.answer_table_data}
                                                        textValue={activeAns.solution_text || activeAns.answer_text || ''}
                                                        onChange={(t, nextText) => {
                                                            if (isSingleSub) {
                                                                updateSubQuestionAnswerMultipleFields(activeSubQuestionIdx, {
                                                                    structured_table: t,
                                                                    answer_table_data: t,
                                                                    ...(nextText !== undefined ? { solution_text: nextText } : {}),
                                                                });
                                                            } else {
                                                                const ma = {
                                                                    ...currentQuestion.matched_answer,
                                                                    structured_table: t,
                                                                    answer_table_data: t,
                                                                    ...(nextText !== undefined ? { solution_text: nextText, answer_text: nextText } : {}),
                                                                };
                                                                updateQuestionField('matched_answer', ma);
                                                            }
                                                        }}
                                                        label={isSingleSub ? `Sub-Question ${currentSubIdentifier} Solution Tables` : "Official Solution Accounting Tables"}
                                                    />

                                                    {/* Sub-Question Solutions Breakdown in Panel 3 (Shown only in COMBINED view) */}
                                                    {!isSingleSub && (currentQuestion.subquestions || []).length > 0 && (
                                                        <div style={{ marginTop: '1rem', borderTop: '2px dashed #cbd5e1', paddingTop: '1rem' }}>
                                                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.65rem' }}>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                                                    <CheckCircle2 size={16} color="#15803d" />
                                                                    <strong style={{ fontSize: '0.85rem', color: '#166534' }}>
                                                                        Sub-Question Suggested Solutions ({(currentQuestion.subquestions || []).length} Parts)
                                                                    </strong>
                                                                </div>
                                                                <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                                                                    Editable per sub-part
                                                                </span>
                                                            </div>

                                                            {(currentQuestion.subquestions || []).map((sq: any, sqIdx: number) => {
                                                                const sqId = sq.identifier || sq.sub_question_number || `${currentQuestion.question_number}(${String.fromCharCode(97 + sqIdx)})`;
                                                                const sqAns = sq.matched_answer || {};
                                                                return (
                                                                    <div
                                                                        key={sqIdx}
                                                                        id={`sol_subq_card_${sqIdx}`}
                                                                        style={{
                                                                            background: '#f8fafc',
                                                                            border: '1px solid #e2e8f0',
                                                                            borderRadius: '8px',
                                                                            padding: '0.75rem',
                                                                            marginBottom: '0.75rem'
                                                                        }}
                                                                    >
                                                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.35rem' }}>
                                                                            <span style={{ fontWeight: 800, fontSize: '0.8rem', color: '#1e293b' }}>
                                                                                Part {sqId} Solution ({sq.marks || 0} Marks)
                                                                            </span>
                                                                            {sqAns.confidence_score !== undefined && (
                                                                                <span className="ai-confidence-pill ai-confidence-high" style={{ fontSize: '0.68rem', padding: '0.1rem 0.35rem' }}>
                                                                                    {Math.round((sqAns.confidence_score || 0) * 100)}% Match
                                                                                </span>
                                                                            )}
                                                                        </div>
                                                                        {sq.question_text && (
                                                                            <p style={{ margin: '0 0 0.4rem', fontSize: '0.75rem', color: '#475569', fontStyle: 'italic', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={sq.question_text}>
                                                                                Q: {sq.question_text}
                                                                            </p>
                                                                        )}
                                                                        <textarea
                                                                            rows={4}
                                                                            value={sqAns.solution_text || sqAns.answer_text || ''}
                                                                            onChange={(e) => updateSubQuestionAnswerField(sqIdx, 'solution_text', e.target.value)}
                                                                            placeholder={`Solution for Part ${sqId}...`}
                                                                            style={{ width: '100%', padding: '0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '0.82rem', lineHeight: '1.4', outline: 'none' }}
                                                                        />
                                                                        <BracketTableConvertBanner
                                                                            text={sqAns.solution_text || sqAns.answer_text || ''}
                                                                            onConvert={() => {
                                                                                const curText = sqAns.solution_text || sqAns.answer_text || '';
                                                                                const res = parseBracketTablesFromText(
                                                                                    curText,
                                                                                    sqAns.structured_table || sqAns.answer_table_data
                                                                                );
                                                                                if (res.error) { showToast(res.error); return; }
                                                                                if (res.addedCount > 0) {
                                                                                    updateSubQuestionAnswerMultipleFields(sqIdx, {
                                                                                        solution_text: res.cleanText,
                                                                                        structured_table: res.tables,
                                                                                        answer_table_data: res.tables,
                                                                                    });
                                                                                    showToast(`✓ Converted ${res.addedCount} [TABLE] block(s) in Part ${sqId}`);
                                                                                }
                                                                            }}
                                                                        />
                                                                        <InlineTablePreview
                                                                            text={sqAns.solution_text || sqAns.answer_text || ''}
                                                                            tableData={sqAns.structured_table || sqAns.answer_table_data || sqAns.table_data}
                                                                            fallbackTableData={hasValidTables(sq.structured_table || sq.table_data) ? (sq.structured_table || sq.table_data) : (currentQuestion.scenario_table_data || currentQuestion.structured_table || currentQuestion.table_data)}
                                                                            title={`Part ${sqId} Solution Preview`}
                                                                            accent="#15803d"
                                                                        />
                                                                        <div style={{ marginTop: '0.5rem' }}>
                                                                            <AccountingTableEditor
                                                                                table={sqAns.structured_table || sqAns.answer_table_data}
                                                                                textValue={sqAns.solution_text || sqAns.answer_text || ''}
                                                                                onChange={(t, nextText) => {
                                                                                    updateSubQuestionAnswerMultipleFields(sqIdx, {
                                                                                        structured_table: t,
                                                                                        answer_table_data: t,
                                                                                        ...(nextText !== undefined ? { solution_text: nextText } : {}),
                                                                                    });
                                                                                }}
                                                                                label={`Part ${sqId} Accounting Tables`}
                                                                            />
                                                                        </div>
                                                                    </div>
                                                                );
                                                            })}
                                                        </div>
                                                    )}
                                                </div>
                                            )}

                                            {/* Tab 2: Working Notes */}
                                            {solutionTab === 'WORKING_NOTES' && (
                                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                                                    <div className="ai-working-notes-box">
                                                        <strong>💡 ICAI Working Notes & Calculations:</strong>
                                                        <p style={{ margin: '0.35rem 0 0', fontSize: '0.8rem' }}>
                                                            Preserved exactly from official answer key to ensure step-marking parity.
                                                        </p>
                                                    </div>
                                                    <textarea
                                                        rows={10}
                                                        value={activeAns.working_notes || ''}
                                                        onChange={(e) => {
                                                            if (isSingleSub) {
                                                                updateSubQuestionAnswerField(activeSubQuestionIdx, 'working_notes', e.target.value);
                                                            } else {
                                                                const ma = { ...currentQuestion.matched_answer, working_notes: e.target.value };
                                                                updateQuestionField('matched_answer', ma);
                                                            }
                                                        }}
                                                        placeholder="Enter working notes, reference formulas, or schedules..."
                                                        style={{ width: '100%', padding: '0.6rem', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '0.85rem', lineHeight: '1.45' }}
                                                    />
                                                </div>
                                            )}

                                            {/* Tab 3: AI Explanation */}
                                            {solutionTab === 'AI_EXPLANATION' && (
                                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                                                    <div style={{ background: '#eef2ff', padding: '0.75rem', borderRadius: '8px', fontSize: '0.8rem', color: '#4338ca' }}>
                                                        <strong>🤖 AI Pedagogical Breakdown:</strong> Kept strictly separate from the student's official answer key.
                                                    </div>
                                                    <textarea
                                                        rows={8}
                                                        value={activeAns.ai_explanation || ''}
                                                        onChange={(e) => {
                                                            if (isSingleSub) {
                                                                updateSubQuestionAnswerField(activeSubQuestionIdx, 'ai_explanation', e.target.value);
                                                            } else {
                                                                const ma = { ...currentQuestion.matched_answer, ai_explanation: e.target.value };
                                                                updateQuestionField('matched_answer', ma);
                                                            }
                                                        }}
                                                        placeholder="Optional conceptual explanation for students who miss this question..."
                                                        style={{ width: '100%', padding: '0.6rem', borderRadius: '8px', border: '1px solid #cbd5e1', fontSize: '0.85rem' }}
                                                    />
                                                </div>
                                            )}
                                        </div>
                                    </>
                                );
                            })()}
                        </div>
                    </div>

                    {/* Bottom Action / Publishing Floating Bar */}
                    <div className="ai-action-bar">
                        <div className="ai-action-bar-left">
                            <span>
                                📄 <strong>{allQuestions.filter(q => q.is_approved).length}</strong> of <strong>{allQuestions.length}</strong> Questions Approved
                            </span>
                            <span>•</span>
                            <span>
                                🎯 Total Marks: <strong>{allQuestions.reduce((acc, q) => acc + (q.marks || 0), 0)}</strong>
                            </span>
                            {totalTablesCount > 0 && (
                                <>
                                    <span>•</span>
                                    <span>
                                        📊 Tables: <strong>{totalTablesCount}</strong>
                                    </span>
                                </>
                            )}
                        </div>

                        <div className="ai-action-bar-right">
                            <button className="ai-btn-secondary" onClick={handleSaveDraft} disabled={isSavingDraft}>
                                <Save size={15} />
                                <span>Save Draft</span>
                            </button>
                            <button
                                className="ai-btn-secondary"
                                onClick={handleApproveAll}
                                style={{ borderColor: '#10b981', color: '#10b981' }}
                            >
                                <Check size={15} />
                                <span>Approve All</span>
                            </button>
                            <button
                                className="ai-btn-publish"
                                onClick={handlePublishAll}
                                disabled={isPublishing}
                                style={{
                                    background: 'linear-gradient(135deg, #15803d 0%, #059669 100%)',
                                    boxShadow: '0 4px 14px rgba(21, 128, 61, 0.35)',
                                    fontWeight: 800
                                }}
                            >
                                <ShieldCheck size={18} />
                                <span>{isPublishing ? 'Publishing Questions...' : `Approve & Publish All Questions (${allQuestions.length})`}</span>
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* ───────────────────────────────────────────────────────────── */}
            {/* VIEW MODE: PAST IMPORTS HISTORY */}
            {/* ───────────────────────────────────────────────────────────── */}
            {viewMode === 'history' && (
                <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '16px', padding: '1.75rem', boxShadow: '0 4px 20px rgba(0,0,0,0.05)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.5rem' }}>
                        <div>
                            <h2 style={{ fontSize: '1.35rem', fontWeight: 800, margin: 0, color: '#0f172a' }}>Past AI Import Records</h2>
                            <p style={{ margin: '0.25rem 0 0', fontSize: '0.85rem', color: '#64748b' }}>Review previously processed batches, question papers, and audit history</p>
                        </div>
                        <button className="ai-btn-secondary" onClick={loadHistory} disabled={loadingHistory}>
                            <RefreshCw size={15} className={loadingHistory ? 'spin' : ''} />
                            <span>Refresh</span>
                        </button>
                    </div>

                    {/* History Tabs */}
                    <div style={{ display: 'flex', gap: '0.75rem', borderBottom: '1px solid #e2e8f0', paddingBottom: '0.75rem', marginBottom: '1.25rem' }}>
                        <button
                            type="button"
                            className={`ai-solution-tab ${historyTab === 'batches' ? 'active' : ''}`}
                            onClick={() => setHistoryTab('batches')}
                            style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}
                        >
                            <Files size={15} />
                            <span>Import Batches ({historyBatches.length})</span>
                        </button>
                        <button
                            type="button"
                            className={`ai-solution-tab ${historyTab === 'jobs' ? 'active' : ''}`}
                            onClick={() => setHistoryTab('jobs')}
                            style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}
                        >
                            <FileText size={15} />
                            <span>Single Paper Jobs ({historyJobs.length})</span>
                        </button>
                    </div>

                    {loadingHistory ? (
                        <div style={{ textAlign: 'center', padding: '3rem', color: '#64748b' }}>
                            <RefreshCw size={24} className="spin" style={{ margin: '0 auto 0.5rem' }} />
                            <span>Loading import records...</span>
                        </div>
                    ) : historyTab === 'batches' ? (
                        historyBatches.length === 0 ? (
                            <div style={{ textAlign: 'center', padding: '3rem', color: '#64748b' }}>
                                No import batches found. Create your first Multi-PDF Batch upload to process QPs and Answers together!
                            </div>
                        ) : (
                            <div style={{ overflowX: 'auto' }}>
                                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.875rem' }}>
                                    <thead>
                                        <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', color: '#475569' }}>
                                            <th style={{ padding: '0.75rem 1rem' }}>Batch Name / Date</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Documents</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Level / Paper</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Questions</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Published</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {historyBatches.map((b) => (
                                            <tr key={b.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>{b.name}</div>
                                                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                                                        {new Date(b.created_at).toLocaleDateString()} {new Date(b.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                    </div>
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                    <span style={{ background: '#eff6ff', color: '#2563eb', padding: '0.2rem 0.55rem', borderRadius: '6px', fontSize: '0.75rem', fontWeight: 700 }}>
                                                        {b.total_documents || b.documents_count || 0} PDFs
                                                    </span>
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                    <div>{b.ca_level}</div>
                                                    <div style={{ fontSize: '0.75rem', color: '#64748b' }}>{b.exam_session} {b.exam_year}</div>
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem', fontWeight: 600 }}>
                                                    {b.total_questions_detected || 0} detected
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                    <span style={{
                                                        padding: '0.25rem 0.6rem',
                                                        borderRadius: '6px',
                                                        fontSize: '0.75rem',
                                                        fontWeight: 700,
                                                        background: b.status === 'published' ? '#dcfce7' : b.status === 'review_required' ? '#fef3c7' : b.status === 'failed' ? '#fee2e2' : '#f1f5f9',
                                                        color: b.status === 'published' ? '#15803d' : b.status === 'review_required' ? '#b45309' : b.status === 'failed' ? '#b91c1c' : '#475569',
                                                    }}>
                                                        {b.status}
                                                    </span>
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem', fontWeight: 700, color: '#16a34a' }}>
                                                    {b.published_questions_count || 0} Live
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                                                        <button
                                                            className="ai-btn-secondary"
                                                            style={{ padding: '0.35rem 0.65rem', fontSize: '0.775rem' }}
                                                            onClick={async () => {
                                                                try {
                                                                    const res = await api.get(`/materials/import-batches/${b.id}/`);
                                                                    const fullBatch = res.data;
                                                                    let payload = fullBatch.batch_payload || fullBatch.extracted_payload || {};
                                                                    let targetJob = fullBatch.active_job || (fullBatch.jobs && fullBatch.jobs.length > 0 ? fullBatch.jobs[0] : null);
                                                                    if (targetJob && (!payload.sections || payload.sections.length === 0)) {
                                                                        try {
                                                                            const jFull = (await api.get(`/materials/import-jobs/${targetJob.id}/`)).data;
                                                                            if (jFull?.extracted_payload?.sections) {
                                                                                payload = jFull.extracted_payload;
                                                                                targetJob = jFull;
                                                                            }
                                                                        } catch {}
                                                                    }
                                                                    if (payload?.sections) {
                                                                        payload = normalizePayloadTablesInPlace(payload).payload;
                                                                    }
                                                                    fullBatch.batch_payload = payload;
                                                                    fullBatch.extracted_payload = payload;
                                                                    setActiveBatch(fullBatch);
                                                                    if (targetJob) {
                                                                        setActiveJob({ ...targetJob, extracted_payload: payload });
                                                                    }
                                                                    if (fullBatch.documents && fullBatch.documents.length > 0) {
                                                                        setSelectedDocId(fullBatch.documents[0].id);
                                                                    }
                                                                    const firstQ = payload?.sections?.[0]?.questions?.[0];
                                                                    if (firstQ) {
                                                                        setSelectedQuestionId(firstQ.question_id);
                                                                    }
                                                                    setViewMode('workspace');
                                                                } catch (err: any) {
                                                                    alert('Could not open batch: ' + (err.response?.data?.error || err.message));
                                                                }
                                                            }}
                                                        >
                                                            <Eye size={13} />
                                                            <span>Open</span>
                                                        </button>
                                                        <button
                                                            className="ai-btn-secondary"
                                                            style={{ padding: '0.35rem 0.55rem', fontSize: '0.775rem' }}
                                                            onClick={() => handleOpenAuditLogs(b.id, b.active_job?.id)}
                                                            title="View Audit Logs"
                                                        >
                                                            <History size={13} />
                                                        </button>
                                                        <button
                                                            className="ai-btn-secondary"
                                                            style={{
                                                                padding: '0.35rem 0.55rem',
                                                                fontSize: '0.775rem',
                                                                color: '#dc2626',
                                                                borderColor: '#fca5a5',
                                                                backgroundColor: '#fef2f2'
                                                            }}
                                                            onClick={() => handleDeleteBatch(b.id, b.name)}
                                                            disabled={deletingHistoryId === b.id}
                                                            title="Delete Batch"
                                                        >
                                                            <Trash2 size={13} />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )
                    ) : (
                        historyJobs.length === 0 ? (
                            <div style={{ textAlign: 'center', padding: '3rem', color: '#64748b' }}>
                                No past single import jobs found.
                            </div>
                        ) : (
                            <div style={{ overflowX: 'auto' }}>
                                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.875rem' }}>
                                    <thead>
                                        <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', color: '#475569' }}>
                                            <th style={{ padding: '0.75rem 1rem' }}>ID / Date</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Question Paper</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Course / Level</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Session</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Status</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Published</th>
                                            <th style={{ padding: '0.75rem 1rem' }}>Action</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {historyJobs.map((j) => (
                                            <tr key={j.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                    <div style={{ fontWeight: 700, color: '#0f172a' }}>#{j.id.slice(0, 8)}</div>
                                                    <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{new Date(j.created_at).toLocaleDateString()}</div>
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem', fontWeight: 600 }}>{j.question_pdf_filename}</td>
                                                <td style={{ padding: '0.75rem 1rem' }}>{j.ca_level}</td>
                                                <td style={{ padding: '0.75rem 1rem' }}>{j.exam_session} {j.exam_year}</td>
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                    <span style={{
                                                        padding: '0.25rem 0.6rem',
                                                        borderRadius: '6px',
                                                        fontSize: '0.75rem',
                                                        fontWeight: 700,
                                                        background: j.status === 'published' ? '#dcfce7' : j.status === 'review_required' ? '#fef3c7' : '#f1f5f9',
                                                        color: j.status === 'published' ? '#15803d' : j.status === 'review_required' ? '#b45309' : '#475569',
                                                    }}>
                                                        {j.status}
                                                    </span>
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem', fontWeight: 700 }}>
                                                    {j.published_question_count || 0} Questions
                                                </td>
                                                <td style={{ padding: '0.75rem 1rem' }}>
                                                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                                                        <button
                                                            className="ai-btn-secondary"
                                                            style={{ padding: '0.35rem 0.75rem', fontSize: '0.8rem' }}
                                                            onClick={async () => {
                                                                const full = (await api.get(`/materials/import-jobs/${j.id}/`)).data;
                                                                setActiveJob(full);
                                                                setViewMode('workspace');
                                                            }}
                                                        >
                                                            <Eye size={14} />
                                                            <span>Open</span>
                                                        </button>
                                                        <button
                                                            className="ai-btn-secondary"
                                                            style={{ padding: '0.35rem 0.55rem', fontSize: '0.8rem' }}
                                                            onClick={() => handleOpenAuditLogs(undefined, j.id)}
                                                            title="View Audit Logs"
                                                        >
                                                            <History size={14} />
                                                        </button>
                                                        <button
                                                            className="ai-btn-secondary"
                                                            style={{
                                                                padding: '0.35rem 0.55rem',
                                                                fontSize: '0.8rem',
                                                                color: '#dc2626',
                                                                borderColor: '#fca5a5',
                                                                backgroundColor: '#fef2f2'
                                                            }}
                                                            onClick={() => handleDeleteJob(j.id, j.question_pdf_filename)}
                                                            disabled={deletingHistoryId === j.id}
                                                            title="Delete Job"
                                                        >
                                                            <Trash2 size={14} />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )
                    )}
                </div>
            )}

            {/* ───────────────────────────────────────────────────────────── */}
            {/* AUDIT LOG MODAL */}
            {/* ───────────────────────────────────────────────────────────── */}
            {showAuditModal && (
                <div className="ai-modal-overlay" onClick={() => setShowAuditModal(false)}>
                    <div className="ai-modal-card" onClick={(e) => e.stopPropagation()}>
                        <div className="ai-modal-header">
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <History size={18} color="#2563eb" />
                                <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, color: '#0f172a' }}>
                                    Import & Publishing Audit Log
                                </h3>
                            </div>
                            <button
                                type="button"
                                style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#64748b' }}
                                onClick={() => setShowAuditModal(false)}
                            >
                                <X size={20} />
                            </button>
                        </div>

                        <div className="ai-modal-body">
                            {loadingAuditLogs ? (
                                <div style={{ textAlign: 'center', padding: '2.5rem', color: '#64748b' }}>
                                    <RefreshCw size={24} className="spin" style={{ margin: '0 auto 0.5rem' }} />
                                    <span>Fetching audit log history...</span>
                                </div>
                            ) : batchAuditLogs.length === 0 ? (
                                <div style={{ textAlign: 'center', padding: '2rem', color: '#64748b' }}>
                                    No audit entries recorded yet.
                                </div>
                            ) : (
                                <table className="ai-audit-table">
                                    <thead>
                                        <tr>
                                            <th>Timestamp</th>
                                            <th>Action</th>
                                            <th>Performed By</th>
                                            <th>Details / Questions</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {batchAuditLogs.map((log) => (
                                            <tr key={log.id}>
                                                <td style={{ whiteSpace: 'nowrap', fontSize: '0.8rem', color: '#64748b' }}>
                                                    {new Date(log.created_at).toLocaleString()}
                                                </td>
                                                <td>
                                                    <span className={`ai-audit-action ${log.action}`}>
                                                        {log.action}
                                                    </span>
                                                </td>
                                                <td style={{ fontSize: '0.825rem', fontWeight: 600 }}>
                                                    {log.user_email || 'System Worker'}
                                                </td>
                                                <td style={{ fontSize: '0.825rem' }}>
                                                    {log.details ? (
                                                        <div>
                                                            {log.details.published_count && (
                                                                <span style={{ fontWeight: 700, color: '#16a34a' }}>
                                                                    Published {log.details.published_count} questions.
                                                                </span>
                                                            )}
                                                            {log.details.message && <span> {log.details.message}</span>}
                                                            {log.details.total_detected && (
                                                                <span> Detected {log.details.total_detected} questions.</span>
                                                            )}
                                                            {log.details.question_number && (
                                                                <span> Q{log.details.question_number} approved.</span>
                                                            )}
                                                        </div>
                                                    ) : (
                                                        <span style={{ color: '#94a3b8' }}>—</span>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </div>

                        <div className="ai-modal-footer">
                            <button className="ai-btn-secondary" onClick={() => setShowAuditModal(false)}>
                                Close
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
