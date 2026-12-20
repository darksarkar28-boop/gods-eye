import crypto from 'node:crypto';

export const FEATURE_ID = 'R32-F24';
export const CONTRACT_ID = 'OWN-01';
export const CONTRACT_NAME = 'contracts.pdf.render.http.v1';
export const EVENT_TYPE =
  'com.aether.r32.r01_deterministic_pdf_branded_report_export.v1';

/**
 * Normalize brand configuration deterministically.
 * @param {Record<string, unknown>} [brand]
 */
function normalizeBrand(brand = {}) {
  const source = brand && typeof brand === 'object' ? brand : {};
  return {
    accentColor: String(source.accentColor || '#0f766e'),
    footerText: String(source.footerText || 'Aether Confidential Export'),
    logoText: String(source.logoText || 'AETHER'),
    name: String(source.name || 'Aether Command'),
    primaryColor: String(source.primaryColor || '#0f172a'),
  };
}

/**
 * Normalize report sections deterministically.
 * @param {Array<Record<string, unknown>>} [sections]
 */
function normalizeSections(sections = []) {
  if (!Array.isArray(sections)) {
    return [];
  }
  return sections.map((sec, index) => {
    const item = sec && typeof sec === 'object' ? sec : {};
    const bullets = Array.isArray(item.bullets)
      ? item.bullets.map((b) => String(b))
      : [];
    const rows = Array.isArray(item.rows)
      ? item.rows.map((r) =>
          Array.isArray(r) ? r.map((c) => String(c)) : [String(r)],
        )
      : [];
    return {
      order: Number.isFinite(Number(item.order))
        ? Number(item.order)
        : index + 1,
      heading: String(item.heading || `Section ${index + 1}`),
      body: String(item.body || ''),
      bullets,
      rows,
    };
  });
}

/**
 * Escape text for safe PDF literal strings (printable ASCII only).
 * @param {unknown} value
 * @returns {string}
 */
function escapePdfText(value) {
  return String(value ?? '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Wrap a single line of text to a target character width deterministically.
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
function wrapLine(text, maxChars = 78) {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return [];
  const words = clean.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Build a deterministic HTML AST representation of a branded report.
 * Contains no timestamps or random identifiers so identical inputs yield identical JSON.
 *
 * @param {{ templateId?: string, title: string, brand?: Record<string, unknown>, sections?: Array<Record<string, unknown>> }} params
 */
export function buildDeterministicHtmlAst({
  templateId = 'executive-sitrep',
  title,
  brand = {},
  sections = [],
}) {
  const normalizedTemplateId = String(templateId || 'executive-sitrep');
  const normalizedTitle = String(title || '').trim();
  const normalizedBrand = normalizeBrand(brand);
  const normalizedSections = normalizeSections(sections);

  const children = [
    {
      tag: 'header',
      attrs: {
        'data-brand': normalizedBrand.name,
        'data-primary-color': normalizedBrand.primaryColor,
        'data-accent-color': normalizedBrand.accentColor,
      },
      children: [
        {
          tag: 'span',
          attrs: { class: 'brand-logo' },
          text: normalizedBrand.logoText,
        },
        { tag: 'h1', attrs: { class: 'report-title' }, text: normalizedTitle },
      ],
    },
    ...normalizedSections.map((section) => {
      const sectionChildren = [
        {
          tag: 'h2',
          attrs: { class: 'section-heading' },
          text: section.heading,
        },
      ];
      if (section.body) {
        sectionChildren.push({
          tag: 'p',
          attrs: { class: 'section-body' },
          text: section.body,
        });
      }
      if (section.bullets.length > 0) {
        sectionChildren.push({
          tag: 'ul',
          attrs: { class: 'section-bullets' },
          children: section.bullets.map((bullet) => ({
            tag: 'li',
            attrs: {},
            text: bullet,
          })),
        });
      }
      if (section.rows.length > 0) {
        sectionChildren.push({
          tag: 'table',
          attrs: { class: 'section-table' },
          children: [
            {
              tag: 'tbody',
              attrs: {},
              children: section.rows.map((row) => ({
                tag: 'tr',
                attrs: {},
                children: row.map((cell) => ({
                  tag: 'td',
                  attrs: {},
                  text: cell,
                })),
              })),
            },
          ],
        });
      }
      return {
        tag: 'section',
        attrs: { 'data-order': section.order },
        children: sectionChildren,
      };
    }),
    {
      tag: 'footer',
      attrs: { class: 'report-footer' },
      children: [{ tag: 'span', attrs: {}, text: normalizedBrand.footerText }],
    },
  ];

  return {
    type: 'document',
    contract: CONTRACT_ID,
    contractName: CONTRACT_NAME,
    templateId: normalizedTemplateId,
    title: normalizedTitle,
    brand: normalizedBrand,
    children,
  };
}

/**
 * Render a valid, deterministic %PDF-1.4 binary Buffer with an exact xref table,
 * trailer, and %%EOF marker. Contains NO timestamps or random IDs so SHA-256 checksums
 * are 100% deterministic across identical inputs.
 *
 * @param {{ title: string, brand?: Record<string, unknown>, sections?: Array<Record<string, unknown>> }} params
 * @returns {Buffer}
 */
export function renderDeterministicPdfBytes({
  title,
  brand = {},
  sections = [],
}) {
  const normalizedTitle = String(title || '').trim();
  const normalizedBrand = normalizeBrand(brand);
  const normalizedSections = normalizeSections(sections);

  /** @type {Array<{ text: string, size: number }>} */
  const lines = [];
  lines.push({
    text: `${normalizedBrand.logoText} | ${normalizedBrand.name}`,
    size: 10,
  });
  lines.push({ text: normalizedTitle, size: 16 });
  lines.push({ text: '-'.repeat(64), size: 9 });

  for (const section of normalizedSections) {
    lines.push({ text: `${section.order}. ${section.heading}`, size: 12 });
    for (const wrapped of wrapLine(section.body, 78)) {
      lines.push({ text: wrapped, size: 10 });
    }
    for (const bullet of section.bullets) {
      for (const wrapped of wrapLine(`* ${bullet}`, 76)) {
        lines.push({ text: wrapped, size: 10 });
      }
    }
    for (const row of section.rows) {
      for (const wrapped of wrapLine(row.join(' | '), 78)) {
        lines.push({ text: wrapped, size: 9 });
      }
    }
    lines.push({ text: ' ', size: 9 });
  }

  lines.push({ text: '-'.repeat(64), size: 9 });
  lines.push({ text: normalizedBrand.footerText, size: 8 });

  const streamOps = ['BT', '48 756 Td'];
  let currentSize = -1;
  for (const line of lines) {
    if (line.size !== currentSize) {
      streamOps.push(`/F1 ${line.size} Tf`);
      streamOps.push(`${Math.round(line.size * 1.4)} TL`);
      currentSize = line.size;
    }
    streamOps.push(`(${escapePdfText(line.text)}) Tj`);
    streamOps.push('T*');
  }
  streamOps.push('ET');
  const streamContent = streamOps.join('\n');
  const streamBuf = Buffer.from(streamContent, 'latin1');

  const obj1 = Buffer.from(
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    'latin1',
  );
  const obj2 = Buffer.from(
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    'latin1',
  );
  const obj3 = Buffer.from(
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    'latin1',
  );
  const obj4 = Buffer.from(
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    'latin1',
  );
  const obj5Header = Buffer.from(
    `5 0 obj\n<< /Length ${streamBuf.length} >>\nstream\n`,
    'latin1',
  );
  const obj5Footer = Buffer.from('\nendstream\nendobj\n', 'latin1');
  const obj5 = Buffer.concat([obj5Header, streamBuf, obj5Footer]);

  const header = Buffer.from('%PDF-1.4\n', 'latin1');
  const objects = [obj1, obj2, obj3, obj4, obj5];

  const offsets = [];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += obj.length;
  }

  const xrefLines = [
    `xref\n0 ${objects.length + 1}\n`,
    '0000000000 65535 f \n',
  ];
  for (const off of offsets) {
    xrefLines.push(`${String(off).padStart(10, '0')} 00000 n \n`);
  }
  const xrefBuf = Buffer.from(xrefLines.join(''), 'latin1');
  const trailerBuf = Buffer.from(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`,
    'latin1',
  );

  return Buffer.concat([header, ...objects, xrefBuf, trailerBuf]);
}

/**
 * Compute SHA-256 hex digest over raw PDF bytes.
 * @param {Buffer} pdfBuffer
 * @returns {string}
 */
export function computePdfChecksum(pdfBuffer) {
  return crypto.createHash('sha256').update(pdfBuffer).digest('hex');
}
