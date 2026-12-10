'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = require('node:fs').constants;
const PDFDocument = require('pdfkit');
const { Pool } = require('pg');
const technicalDataHandler = require('./technical-data');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const outputRoot = process.env.JOBCARDS_DIR || '/jobcards';
const handleTechnicalData = technicalDataHandler(outputRoot, pool, send);
const contractingCompany = 'SINABO_CONTRACTING';
const contractingFolder = 'SINABO Contracting';
const companyNumbering = new Map([
  ['SINABO', { prefix: 'SINABO', sequence: 'public.job_card_sinabo_seq' }],
  [contractingCompany, { prefix: 'SCT', sequence: 'public.job_card_sinabo_contracting_seq' }],
  ['UES', { prefix: 'UES', sequence: 'public.job_card_ues_seq' }],
  ['USS', { prefix: 'USS', sequence: 'public.job_card_uss_seq' }]
]);
// Contracting cards use the existing SINABO database company, with the card type in details.
const cardCompanySql = `CASE
  WHEN company = 'SINABO' AND details->>'company' = '${contractingCompany}' THEN '${contractingCompany}'
  ELSE company
END`;
const maxBodyBytes = 4 * 1024 * 1024;

function send(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > maxBodyBytes) {
        reject(Object.assign(new Error('Request is too large'), { status: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function clean(value, limit = 500) {
  return String(value ?? '').trim().slice(0, limit);
}

function readWorkDays(value = []) {
  const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
  const validDate = date => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsed = new Date(date);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  };
  const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  const seen = new Set();
  if (!Array.isArray(value)) throw Object.assign(new Error('Invalid days worked.'), { status: 400 });
  return value.map(day => {
    const { date, start, finish } = day || {};
    if (!validDate(date) || !timePattern.test(start) || !timePattern.test(finish) || start === finish || seen.has(date)) {
      throw Object.assign(new Error('Enter a unique date and different start and finish times for each day worked.'), { status: 400 });
    }
    seen.add(date);
    return { date, start, finish, minutes: (minutes(finish) - minutes(start) + 1440) % 1440 };
  }).sort((a, b) => a.date.localeCompare(b.date));
}

function signatureBuffer(value) {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(value || ''));
  if (!match) throw new Error('Both signatures must be captured before submitting.');
  const bytes = Buffer.from(match[1], 'base64');
  if (!bytes.length || bytes.length > 400 * 1024) throw new Error('Signature image is invalid or too large.');
  return bytes;
}

function createPdf(data, signer, signatures, jobCardNumber) {
  return new Promise((resolve, reject) => {
    const company = data.company || 'SINABO';
    const contracting = company === contractingCompany;
    const utility = company !== 'SINABO';
    const refuel = !utility && data.serviceType === 'Refuel';
    const companyName = contracting ? 'Sinabo Contracting' : company;
    const title = jobCardNumber ? `${companyName} Job Card ${jobCardNumber}` : `${companyName} Job Card`;
    const doc = new PDFDocument({ size: 'A4', margin: 16, info: { Title: title, Author: signer } });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    const left = 20, width = doc.page.width - 40;
    const ink = '#20252d', muted = '#68717d', red = '#a71932', rule = '#aeb5bf';
    const people = Array.isArray(data.personnel) ? [...new Set(data.personnel.map(n => clean(n, 120)).filter(Boolean))].slice(0, 20) : [];
    const checks = Array.isArray(data.checks)
      ? data.checks.slice(0, 16).filter(row => row.label !== 'Battery electrolyte level')
      : [];
    const readings = Array.isArray(data.readings) ? data.readings.slice(0, 20) : [];
    const runTests = Array.isArray(data.runTests)
      ? data.runTests.slice(0, 12).filter(row => row.label !== 'Check speed cut out relay')
      : [];
    const controlTests = Array.isArray(data.controlTests) ? data.controlTests.slice(0, 8) : [];
    const tests = [...runTests, ...controlTests];
    const parts = Array.isArray(data.parts) ? data.parts.slice(0, 20) : [];

    function fit(value, w, font = 'Helvetica', size = 6, max = 1000) {
      let s = clean(value, max).replace(/\s+/g, ' ');
      if (!s) return '-';
      doc.font(font).fontSize(size);
      if (doc.widthOfString(s) <= w) return s;
      while (s.length > 1 && doc.widthOfString(s + '...') > w) s = s.slice(0, -1);
      return s.trimEnd() + '...';
    }
    function wrap(value, w, size, maxLines, max = 3000) {
      const words = clean(value, max).replace(/\s+/g, ' ').split(' ').filter(Boolean);
      if (!words.length) return ['-'];
      doc.font('Helvetica').fontSize(size);
      const out = [];
      let line = '', clipped = false;
      for (const word of words) {
        const candidate = line ? line + ' ' + word : word;
        if (doc.widthOfString(candidate) <= w) { line = candidate; continue; }
        if (line) out.push(line);
        line = word;
        if (out.length >= maxLines) { clipped = true; break; }
      }
      if (line && out.length < maxLines) out.push(line);
      if (clipped || (out.length === maxLines && words.join(' ').length > out.join(' ').length)) out[out.length - 1] = fit(out[out.length - 1] + '...', w, 'Helvetica', size, max);
      return out.length ? out : ['-'];
    }
    function heading(text, y, x = left, w = width) {
      doc.font('Helvetica-Bold').fontSize(7.2).fillColor(red).text(text.toUpperCase(), x, y, { width: w, lineBreak: false });
      doc.moveTo(x, y + 9).lineTo(x + w, y + 9).strokeColor(rule).lineWidth(0.55).stroke();
      return y + 12;
    }
    function field(label, value, x, y, w, h, maxLines = 1) {
      doc.rect(x, y, w, h).fillAndStroke('#f2f3f5', rule);
      doc.font('Helvetica').fontSize(5.8).fillColor(muted).text(fit(label, w - 8, 'Helvetica', 5.8, 120), x + 4, y + 2, { width: w - 8, lineBreak: false });
      wrap(value, w - 8, 7.2, maxLines, 1000).forEach((s, i) => doc.font('Helvetica-Bold').fontSize(7.2).fillColor(ink)
        .text(s, x + 4, y + 9 + i * 8.2, { width: w - 8, lineBreak: false }));
    }
    function grid(items, cols, y, h = 21, lines = 1) {
      const gap = 4, cw = (width - gap * (cols - 1)) / cols;
      items.forEach(([label, value], i) => field(label, value, left + (i % cols) * (cw + gap), y + Math.floor(i / cols) * h, cw, h, lines));
      return y + Math.ceil(items.length / cols) * h;
    }
    function block(label, value, x, y, w, h, count = 3, size = 6.1, limit = 3000) {
      doc.rect(x, y, w, h).fillAndStroke('#fff', rule);
      doc.font('Helvetica-Bold').fontSize(5.8).fillColor(muted).text(fit(label, w - 8, 'Helvetica-Bold', 5.8, 120), x + 4, y + 3, { width: w - 8, lineBreak: false });
      wrap(value, w - 8, size, count, limit).forEach((s, i) => doc.font('Helvetica').fontSize(size).fillColor(ink)
        .text(s, x + 4, y + 11 + i * (size + 1), { width: w - 8, lineBreak: false }));
    }
    function stack(label, rows, x, y, w, h) {
      doc.rect(x, y, w, h).fillAndStroke('#fff', rule);
      doc.font('Helvetica-Bold').fontSize(7.2).fillColor(red).text(label.toUpperCase(), x + 4, y + 3, { width: w - 8, lineBreak: false });
      const rh = (h - 14) / rows.length;
      rows.forEach(([name, value], i) => {
        const yy = y + 13 + i * rh, lw = w * 0.38;
        doc.font('Helvetica-Bold').fontSize(5.5).fillColor(muted).text(fit(name, lw - 6, 'Helvetica-Bold', 5.2, 80), x + 4, yy, { width: lw - 6, lineBreak: false });
        doc.font('Helvetica').fontSize(5.8).fillColor(ink).text(fit(value, w - lw - 10, 'Helvetica', 5.8, 200), x + lw, yy, { width: w - lw - 6, lineBreak: false });
        if (i < rows.length - 1) doc.moveTo(x + 4, yy + rh - 1).lineTo(x + w - 4, yy + rh - 1).strokeColor('#ddd').lineWidth(0.3).stroke();
      });
    }
    function table(label, headers, rows, x, y, w, ratios) {
      doc.font('Helvetica-Bold').fontSize(6).fillColor(red).text(label.toUpperCase(), x, y, { width: w, lineBreak: false });
      const hy = y + 9, widths = ratios.map(v => w * v);
      let xx = x;
      headers.forEach((s, i) => {
        doc.rect(xx, hy, widths[i], 8).fillAndStroke('#e0e3e7', rule);
        doc.font('Helvetica-Bold').fontSize(5.5).fillColor(muted).text(fit(s, widths[i] - 4, 'Helvetica-Bold', 5.5, 60), xx + 2, hy + 1.5, { width: widths[i] - 4, lineBreak: false });
        xx += widths[i];
      });
      rows.forEach((row, ri) => {
        const yy = hy + 8 + ri * 9.7;
        let cx = x;
        row.forEach((v, ci) => {
          const font = ci === 0 ? 'Helvetica-Bold' : 'Helvetica';
          doc.rect(cx, yy, widths[ci], 9.7).fillAndStroke(ri % 2 ? '#fff' : '#f8f8f9', '#d3d7dc');
          doc.font(font).fontSize(6.0).fillColor(ink).text(fit(v, widths[ci] - 4, font, 6.0, 240), cx + 2, yy + 1.5, { width: widths[ci] - 4, lineBreak: false });
          cx += widths[ci];
        });
      });
      return hy + 8 + rows.length * 9.7;
    }
    function signBlock(y) {
      y = heading(utility ? 'Customer and technician signatures' : 'Acknowledgement and signatures', y);
      const gap = 10, cw = (width - gap) / 2;
      field('Customer representative name (print)', data.customerRepName, left, y, cw, 19);
      field('Serviceman name (print)', signer, left + cw + gap, y, cw, 19);
      const sy = y + 22, sh = 60;
      if (signatures) doc.image(signatures.customer, left, sy, { fit: [cw, sh], align: 'center', valign: 'center' });
      if (signatures) doc.image(signatures.serviceman, left + cw + gap, sy, { fit: [cw, sh], align: 'center', valign: 'center' });
      doc.moveTo(left, sy + sh).lineTo(left + cw, sy + sh).strokeColor(rule).stroke();
      doc.moveTo(left + cw + gap, sy + sh).lineTo(left + width, sy + sh).strokeColor(rule).stroke();
      doc.font('Helvetica').fontSize(5.5).fillColor(muted).text('Customer representative signature', left, sy + sh + 2, { width: cw, align: 'center', lineBreak: false });
      doc.text('Technician / serviceman signature', left + cw + gap, sy + sh + 2, { width: cw, align: 'center', lineBreak: false });
      return sy + sh + 11;
    }

    const logo = data.company === 'UES' ? ['ues-logo.jpg', 180, 111 / 240] : data.company === 'USS' ? ['uss-logo.png', 190, 1032 / 2831] : ['sinabo-logo.png', 150, 120 / 326];
    const logoH = logo[1] * logo[2], logoY = 18;
    doc.image(path.join(__dirname, 'assets', logo[0]), (doc.page.width - logo[1]) / 2, logoY, { width: logo[1], height: logoH });
    if (!utility && clean(data.serviceType)) {
      const serviceTypeWidth = 124;
      const serviceTypeHeight = 22;
      field('Service type', data.serviceType, left + width - serviceTypeWidth,
        logoY + (logoH - serviceTypeHeight) / 2, serviceTypeWidth, serviceTypeHeight);
    }
    let y = logoY + logoH + 3;
    let referenceLabel = utility ? 'JOB CARD NO.' : 'SERVICE SCHEDULE';
    if (contracting) referenceLabel = 'SINABO CONTRACTING - ' + referenceLabel;
    const headingText = jobCardNumber
      ? `${contracting ? 'SINABO CONTRACTING - ' : ''}JOB CARD NO. ${jobCardNumber}`
      : `${referenceLabel} ${clean(data.serviceScheduleNo, 50)}`;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(ink).text(headingText, left, y, { width, align: 'center', lineBreak: false });
    y += 14;
    if (!signatures) {
      doc.font('Helvetica-Bold').fontSize(8).fillColor(red).text('UNSIGNED COPY - FOR CUSTOMER SIGNATURE', left, y, { width, align: 'center', lineBreak: false });
      y += 12;
    }

    function formatTimeRange(start, finish, savedDuration) {
      if (!start && !finish) return savedDuration;
      return `Start ${start || '-'} / Finish ${finish || '-'}`;
    }

    const travelDays = readWorkDays(data.travelDays);
    const travelTime = travelDays.length ? 'See Travel Days' : formatTimeRange(data.travelStart, data.travelFinish, data.travelTime);
    const siteTime = formatTimeRange(data.siteStart || data.timeStart, data.siteFinish || data.timeFinish);
    const siteDetails = [siteTime, data.timeOnSite].filter(Boolean).join(' / ');

    if (utility) {
      y = grid([['Date', data.date], ['Job No.', data.jobNo || data.serviceScheduleNo], ['Customer', data.customer], ['Quote No.', data.quoteNo], ['Order No.', data.orderNo], ['Required Date', data.requiredDate], ['Site', data.site]], 3, y, 28) + 4;
      y = heading('Personnel and odometer', y);
      const gap = 5, cw = (width - gap) / 2;
      block('Personnel', people.join(', ') || 'None recorded', left, y, cw, 108, 8, 6.5, 1500);
      stack('Odometer', [['Opening', data.odometerOpening], ['Closing', data.odometerClosing]], left + cw + gap, y, cw, 108);
      y += 112;
      y = heading('Job description and works', y);
      const tg = 5, tw = (width - tg * 2) / 3;
      block('Tasks', data.tasks, left, y, tw, 115, 8, 6.6, 3000);
      block('Works complete', data.worksComplete, left + tw + tg, y, tw, 115, 8, 6.6, 1500);
      block('Works in progress', data.worksInProgress, left + (tw + tg) * 2, y, tw, 115, 8, 6.6, 1500);
      y += 119;
      y = heading('Additional work / equipment', y);
      y = grid([['Additional work / equipment', data.additionalWork], ['Requested by', data.requestedBy], ['Request date', data.requestDate], ['Billing', data.billing]], 3, y, 36, 2) + 4;
      y = heading('Travel and notes', y);
      y = grid([['Travel time', travelTime], ['Time on site', siteDetails], ['Kilometres', data.kilometres], ['Total hours', data.totalHours]], 4, y, 29, 2) + 4;
      block('Remarks', data.remarks, left, y, width, 82, 8, 6.4, 2000);
      y += 86;
    } else {
      y = grid([
        ['Job No.', data.jobNo || data.unitRef], ['Date', data.date], ['Service Schedule No.', data.serviceScheduleNo],
        ['Customer', data.customer], ['Order number', data.orderNo], ['Site', data.site],
        ['Hour metre', data.hourMetre], ['Engine type', data.engineType], ['Alternator type', data.alternatorType],
        ...(refuel ? [['Diesel Filled (litres)', data.dieselFilled]] : [])
      ], 3, y, 24) + 4;
      y = heading('Personnel on site', y);
      block('Personnel', people.join(', ') || 'None recorded', left, y, width, 28, 2, 6, 1500);
      y += 32;
      const gap = 10, tw = (width - gap) / 2;
      const checkRows = checks.map(r => [r.label, r.result, r.notes]);
      const readingRows = readings.map(r => [r.label, r.unit ? (r.value || '') + ' ' + r.unit : r.value, r.notes]);
      const pair = (a, b, at) => Math.max(table(a.title, a.headers, a.rows, left, at, tw, a.ratios), table(b.title, b.headers, b.rows, left + tw + gap, at, tw, b.ratios));
      if (!refuel) y = pair({ title: 'Generator checks', headers: ['Check', 'Result', 'Notes'], rows: checkRows, ratios: [0.43, 0.21, 0.36] },
        { title: 'Alternator and generator readings', headers: ['Reading', 'Value', 'Notes'], rows: readingRows, ratios: [0.48, 0.2, 0.32] }, y) + 5;
      const testRows = (refuel ? controlTests : tests).map(r => [r.label, r.unit ? (r.result || '') + ' ' + r.unit : r.result, r.notes]);
      y = pair({ title: refuel ? 'Control panel tests' : 'Run engine and control panel tests', headers: ['Test', 'Result', 'Notes'], rows: testRows, ratios: [0.5, 0.2, 0.3] },
        { title: 'Parts / consumables supplied', headers: ['Item', 'Qty', 'Notes'], rows: parts.map(r => [r.item, r.quantity, r.notes]), ratios: [0.52, 0.16, 0.32] }, y) + 5;
      y = grid([
        ['Travel time', travelTime],
        ['Time on site', siteDetails],
        ['Kilometres', data.kilometres]
      ], 3, y, 22) + 4;
      block('Remarks', data.remarks, left, y, width, 34, 3, 6.4, 2000);
      y += 36;
    }
    function renderDayTable(title, hoursLabel, workDays) {
      if (!workDays.length) return;
      const duration = minutes => `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
      const total = workDays.reduce((sum, day) => sum + day.minutes, 0);
      const rows = workDays.map(day => [day.date, day.start, day.finish, duration(day.minutes)]);
      rows.push(['Total', `${workDays.length} ${workDays.length === 1 ? 'day' : 'days'}`, '', duration(total)]);
      const headers = ['Date', 'Start', 'Finish', hoursLabel];
      const bottom = doc.page.height - 16;
      while (rows.length) {
        const capacity = Math.floor((bottom - y - 125) / 9.7);
        if (capacity < Math.min(2, rows.length)) {
          doc.addPage();
          y = heading(headingText + ' / Job No. ' + clean(data.jobNo || data.unitRef || data.serviceScheduleNo, 80), 20);
          continue;
        }
        const count = rows.length === capacity + 1 ? capacity - 1 : capacity;
        y = table(title, headers, rows.splice(0, count), left, y, width, [0.28, 0.24, 0.24, 0.24]) + 5;
      }
    }
    renderDayTable('Days worked', 'Hours worked', readWorkDays(data.workDays));
    renderDayTable('Travel days', 'Travel hours', travelDays);
    y = signBlock(y + 1);
    if (y < doc.page.height - 25) doc.font('Helvetica-Bold').fontSize(6.2).fillColor(muted).text('Thank you for your business.', left, y + 3, { width, align: 'center', lineBreak: false });
    doc.end();
  });
}

async function publishPdf(filePath, pdf) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const file = await fs.open(filePath, 'wx');
  try {
    await file.writeFile(pdf);
    await file.close();
  } catch (error) {
    await file.close().catch(() => {});
    await fs.unlink(filePath).catch(cleanupError => {
      if (cleanupError.code !== 'ENOENT') console.error('Incomplete job card cleanup failed:', cleanupError.message);
    });
    throw error;
  }
}

async function handleSubmit(req, res, unsigned = false) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token || token.length > 256) return send(res, 401, { error: 'Please sign in before submitting a job card.' });
  let client;
  let inTransaction = false;
  try {
    const data = await readJson(req);
    readWorkDays(data.workDays);
    readWorkDays(data.travelDays);
    const company = clean(data.company, 20).toUpperCase();
    const numbering = companyNumbering.get(company);
    if (!numbering) return send(res, 400, { error: 'Select a valid company.' });
    data.company = company;
    if (company === 'SINABO' && (!clean(data.customer) || !clean(data.site) || !clean(data.serviceScheduleNo) || !clean(data.jobNo || data.unitRef))) return send(res, 400, { error: 'Complete the customer, site, service schedule number and Job No.' });
    if (company !== 'SINABO' && (!clean(data.customer) || !clean(data.site) || !clean(data.serviceScheduleNo) || !clean(data.date))) return send(res, 400, { error: 'Complete the date, customer, site and Job No.' });
    const clientId = clean(data.clientId, 120);
    if (!unsigned && clientId.length < 8) return send(res, 400, { error: 'Submission reference is missing. Please try again.' });

    const signatures = unsigned ? null : { customer: signatureBuffer(data.customerSignature), serviceman: signatureBuffer(data.servicemanSignature) };
    client = await pool.connect();
    const session = await client.query(`
      SELECT a.name
        FROM public.staff_sessions s
        JOIN public.staff_accounts a ON a.name = s.staff_name
       WHERE s.token = $1 AND s.expires_at > NOW() AND a.active IS TRUE
       LIMIT 1`, [token]);
    if (!session.rowCount) return send(res, 401, { error: 'Your sign-in session expired. Sign in again to submit.' });
    const submittedBy = session.rows[0].name;
    if (clean(data.servicemanName, 160) !== submittedBy) return send(res, 403, { error: `Sign in as ${clean(data.servicemanName, 160) || 'the serviceman'} to upload this signed job card.` });
    if (unsigned) {
      const pdf = await createPdf(data, submittedBy, null, null);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="unsigned-job-card.pdf"',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(pdf);
    }
    const id = crypto.createHash('sha256').update(clientId).digest('hex').slice(0, 32);
    await client.query('BEGIN');
    inTransaction = true;
    // A retry and the original request must resolve to the same submission record.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [id]);
    const previous = await client.query(`
      SELECT ${cardCompanySql} AS company, company AS "storedCompany",
             file_name AS "fileName", submitted_by AS "submittedBy",
             job_card_number AS "jobCardNumber"
        FROM public.job_cards
       WHERE id = $1`, [id]);
    if (previous.rowCount) {
      const { storedCompany, ...saved } = previous.rows[0];
      if (saved.company !== company) return send(res, 409, { error: 'This submission reference is already recorded under another company.' });
      if (saved.submittedBy !== submittedBy) return send(res, 403, { error: 'This card belongs to a different submitter.' });
      const folder = company === contractingCompany && storedCompany === 'SINABO' ? contractingFolder : storedCompany;
      const savedPath = path.join(outputRoot, folder, saved.fileName);
      try {
        await fs.access(savedPath);
        return send(res, 200, { ok: true, id, ...saved, folder, alreadySubmitted: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      // The database can retain the submission record after a share was detached or its PDF was removed.
      // Rebuild the missing file before reporting success for a retry.
      const pdf = await createPdf(data, submittedBy, signatures, saved.jobCardNumber);
      await publishPdf(savedPath, pdf);
      return send(res, 200, { ok: true, id, ...saved, folder, restoredFile: true });
    }
    const { rows: [number] } = await client.query('SELECT nextval($1::regclass)::text AS value', [numbering.sequence]);
    const jobCardNumber = `${numbering.prefix}-${number.value.padStart(6, '0')}`;
    const jobNo = clean(company === 'SINABO' ? (data.jobNo || data.unitRef) : data.serviceScheduleNo, 80).replace(/[^A-Za-z0-9_-]/g, '_');
    const fileName = `${company}_JC_${jobNo}_${jobCardNumber}.pdf`;
    const contracting = company === contractingCompany;
    const storedCompany = contracting ? 'SINABO' : company;
    const folder = contracting ? contractingFolder : company;
    const pdf = await createPdf(data, submittedBy, signatures, jobCardNumber);
    const auditData = { ...data, clientId };
    delete auditData.customerSignature;
    delete auditData.servicemanSignature;
    await client.query(`
      INSERT INTO public.job_cards (id, company, file_name, submitted_by, customer, service_schedule_no, details, job_card_number)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [id, storedCompany, fileName, submittedBy, clean(data.customer, 200), clean(data.serviceScheduleNo, 100), JSON.stringify(auditData), jobCardNumber]);
    await publishPdf(path.join(outputRoot, folder, fileName), pdf);
    await client.query('COMMIT');
    inTransaction = false;
    send(res, 201, { ok: true, id, company, folder, fileName, submittedBy, jobCardNumber });
  } catch (error) {
    const status = error.status || 500;
    console.error('Job card submission failed:', error.message);
    send(res, status, { error: status === 500 ? 'The job card could not be saved. Keep it on this device and try again.' : error.message });
  } finally {
    if (client) {
      let rollbackError;
      if (inTransaction) {
        try { await client.query('ROLLBACK'); } catch (error) { rollbackError = error; }
      }
      client.release(rollbackError);
    }
  }
}

async function downloadSavedPdf(res, id, submittedBy) {
  const result = await pool.query(`
    SELECT ${cardCompanySql} AS company, company AS "storedCompany", file_name AS "fileName"
      FROM public.job_cards
     WHERE id = $1 AND submitted_by = $2`, [id, submittedBy]);
  if (!result.rowCount) return send(res, 404, { error: 'Job card not found in your upload history.' });
  const { company, storedCompany, fileName } = result.rows[0];
  const folder = company === contractingCompany && storedCompany === 'SINABO' ? contractingFolder : storedCompany;
  const unavailable = () => send(res, 404, { error: 'The saved PDF could not be found in the company folder.' });
  if (!companyNumbering.has(company) || !/^[A-Za-z0-9_-]+\.pdf$/i.test(fileName)) return unavailable();

  try {
    const target = path.join(await fs.realpath(outputRoot), folder, fileName);
    if (await fs.realpath(target) !== target) return unavailable();
    const file = await fs.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    let pdf;
    try {
      if (!(await file.stat()).isFile()) return unavailable();
      pdf = await file.readFile();
    } finally {
      await file.close();
    }
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(pdf);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return unavailable();
    throw error;
  }
}

async function handleHistory(req, res, downloadId = null) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token || token.length > 256) return send(res, 401, { error: 'Please sign in to view your job card history.' });
  try {
    const session = await pool.query(`
      SELECT a.name
        FROM public.staff_sessions s
        JOIN public.staff_accounts a ON a.name = s.staff_name
       WHERE s.token = $1 AND s.expires_at > NOW() AND a.active IS TRUE
       LIMIT 1`, [token]);
    if (!session.rowCount) return send(res, 401, { error: 'Your sign-in session expired.' });
    if (downloadId !== null) return await downloadSavedPdf(res, downloadId, session.rows[0].name);
    const result = await pool.query(`
      SELECT id, ${cardCompanySql} AS company, file_name AS "fileName", submitted_by AS "submittedBy",
             customer, service_schedule_no AS "serviceScheduleNo", submitted_at AS "submittedAt",
             details->>'clientId' AS "clientId", job_card_number AS "jobCardNumber",
             COALESCE(NULLIF(details->>'jobNo', ''), NULLIF(details->>'unitRef', ''), service_schedule_no) AS "jobNo"
        FROM public.job_cards j
       WHERE j.submitted_by = $1
       ORDER BY j.submitted_at DESC
       LIMIT 100`, [session.rows[0].name]);
    send(res, 200, { ok: true, records: result.rows });
  } catch (error) {
    console.error('Job card history failed:', error.message);
    send(res, 500, { error: downloadId === null ? 'Could not load job card history.' : 'Could not read the saved job card PDF.' });
  }
}

const cartrackRequests = new Map();
const cartrackCache = new Map();

async function fetchCartrackStatus(username, password, registration) {
  const url = new URL('https://fleetapi-za.cartrack.com/rest/vehicles/status');
  url.searchParams.set('filter[registration]', registration);
  const response = await fetch(url, {
    headers: {Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64')},
    signal: AbortSignal.timeout(8000),
    redirect: 'error'
  });
  if (!response.ok) {
    if ([401, 403].includes(response.status)) throw new Error('Cartrack rejected the API credentials or permissions.');
    throw new Error('Cartrack is temporarily unavailable.');
  }
  const payload = await response.json();
  if (!Array.isArray(payload.data)) throw new Error('Cartrack returned an unexpected response.');
  const matches = payload.data.filter(row => String(row.registration || '').toUpperCase().replace(/\s+/g, '') === registration);
  if (!matches.length) throw new Error('Cartrack has no matching vehicle for this registration. Check the credential’s vehicle access.');
  if (matches.length > 1) throw new Error('Cartrack returned multiple exact matches for this registration.');
  const vehicle = matches[0];
  const {latitude, longitude, updated} = vehicle.location || {};
  const hasPosition = Number.isFinite(latitude) && Math.abs(latitude) <= 90
    && Number.isFinite(longitude) && Math.abs(longitude) <= 180;
  const timestamp = typeof updated === 'string' ? updated : vehicle.event_ts;
  const status = {
    ignition: typeof vehicle.ignition === 'boolean' ? vehicle.ignition : null,
    latitude: hasPosition ? latitude : null,
    longitude: hasPosition ? longitude : null,
    updatedAt: typeof timestamp === 'string' ? timestamp : null
  };
  return status;
}

async function fetchCartrackWeeklyDistance(username, password, registration, start, end) {
  const url = new URL('https://fleetapi-za.cartrack.com/rest/trips/' + encodeURIComponent(registration));
  url.searchParams.set('start_timestamp', new Date(start).toISOString());
  url.searchParams.set('end_timestamp', new Date(end - 1).toISOString());
  url.searchParams.set('incl_private', 'true');
  url.searchParams.set('limit', '250');
  const signal = AbortSignal.timeout(15000);
  const seen = new Set();
  let meters = 0;
  for (let page = 1; page <= 20; page++) {
    url.searchParams.set('page', String(page));
    const response = await fetch(url, {
      headers: {Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64')},
      redirect: 'error', signal
    });
    if ([401, 403, 404].includes(response.status)) throw new Error('Cartrack trip history is unavailable for this vehicle or credential.');
    if (!response.ok) throw new Error('Cartrack could not load trip history.');
    const payload = await response.json();
    if (!Array.isArray(payload.data)) throw new Error('Cartrack returned an unexpected trip response.');
    for (const trip of payload.data) {
      if (String(trip.registration || '').toUpperCase().replace(/\s+/g, '') !== registration) continue;
      if (!trip.end_timestamp) continue;
      let timestamp = trip.end_timestamp.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
      if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp)) timestamp += '+02:00';
      const finished = Date.parse(timestamp);
      if (!Number.isFinite(finished)) throw new Error('Cartrack returned an unreadable trip date.');
      if (finished < start || finished >= end || seen.has(trip.trip_id)) continue;
      if (trip.trip_id == null) throw new Error('Cartrack returned a trip without an ID.');
      const odometerDistance = Number.isFinite(trip.start_odometer) && Number.isFinite(trip.end_odometer)
        ? trip.end_odometer - trip.start_odometer : NaN;
      const distance = trip.trip_distance ?? odometerDistance;
      if (!Number.isFinite(distance) || distance < 0) throw new Error('Cartrack did not provide distance for every completed trip.');
      seen.add(trip.trip_id);
      meters += distance;
    }
    if (!payload.data.length || (Number.isFinite(payload.meta?.total) && page * 250 >= payload.meta.total)) {
      if (!seen.size) await fetchCartrackStatus(username, password, registration);
      return {km: meters / 1000};
    }
  }
  throw new Error('Cartrack returned more trips than could be checked for this week.');
}

async function handleCartrackStatus(req, res, vehicleId, week = null) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token || token.length > 256) return send(res, 401, {error: 'Sign in to view Cartrack status.'});
  try {
    const session = await pool.query(`
      SELECT a.role FROM public.staff_sessions s
      JOIN public.staff_accounts a ON a.name = s.staff_name
      WHERE s.token = $1 AND s.expires_at > NOW() AND a.active IS TRUE LIMIT 1`, [token]);
    if (!session.rowCount) return send(res, 401, {error: 'Your sign-in session expired.'});
    if (!['Master Admin', 'Manager'].includes(session.rows[0].role)) return send(res, 403, {error: 'Manager access is required to view vehicle locations.'});
    const {CARTRACK_API_USERNAME: username, CARTRACK_API_PASSWORD: password} = process.env;
    if (!username || !password) return send(res, 503, {error: 'Cartrack credentials have not been configured on TrueNAS.'});
    const vehicles = await pool.query("SELECT name, condition_notes, notes FROM public.tools WHERE id = $1 AND category = 'Fleet / Vehicle'", [vehicleId]);
    if (!vehicles.rowCount) return send(res, 404, {error: 'Fleet vehicle not found.'});
    const vehicle = vehicles.rows[0];
    const metadata = (vehicle.condition_notes || vehicle.notes || '').match(/\[REG:([^\]]+)\]/)?.[1];
    const nameRegistration = vehicle.name.match(/\(([A-Z0-9][A-Z0-9 -]{2,14})\)\s*$/i)?.[1];
    const registration = String(metadata || nameRegistration || '').toUpperCase().replace(/\s+/g, '');
    if (!/^(?=.*\d)[A-Z0-9-]{3,15}$/.test(registration)) {
      return send(res, 422, {error: 'Add a registration to this fleet vehicle to check its Cartrack location.'});
    }
    if (week !== null) {
      const start = Date.parse(week + 'T00:00:00+02:00');
      const localDay = new Date(start + 7200000);
      if (!Number.isFinite(start) || localDay.toISOString().slice(0, 10) !== week || localDay.getUTCDay() !== 1 || start > Date.now()) {
        return send(res, 400, {error: 'Choose a week starting on Monday.'});
      }
      try {
        const distance = await fetchCartrackWeeklyDistance(username, password, registration, start, start + 7 * 86400000);
        return send(res, 200, distance);
      } catch (error) {
        return send(res, 502, {error: error.message.startsWith('Cartrack ') ? error.message : 'Could not reach Cartrack trip history.'});
      }
    }
    for (const [key, entry] of cartrackCache) {
      if (Date.now() >= entry.expires) cartrackCache.delete(key);
    }
    if (!cartrackCache.has(registration)) {
      if (!cartrackRequests.has(registration)) {
        const request = fetchCartrackStatus(username, password, registration)
          .then(status => { cartrackCache.set(registration, {status, expires: Date.now() + 30000}); })
          .finally(() => cartrackRequests.delete(registration));
        cartrackRequests.set(registration, request);
      }
      try { await cartrackRequests.get(registration); }
      catch (error) {
        const message = error.message.startsWith('Cartrack ') ? error.message : 'Could not reach Cartrack. Try again.';
        return send(res, 502, {error: message});
      }
    }
    return send(res, 200, cartrackCache.get(registration).status);
  } catch {
    return send(res, 500, {error: 'Could not verify access to Cartrack status.'});
  }
}

async function handleAllocationOverview(req, res, {period, from, to}) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token || token.length > 256) return send(res, 401, {error: 'Sign in to view allocations.'});
  const isDate = value => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && value >= '0001-01-01';
  };
  const custom = from !== null || to !== null;
  if (custom ? !isDate(from) || !isDate(to) || from > to : !['day', 'week', 'month'].includes(period)) {
    return send(res, 400, {error: 'Select a valid allocation date range.'});
  }
  try {
    const session = await pool.query(`
      SELECT public.ug_has_perm(a.role, a.permissions, 'canViewDashboard') AS allowed
      FROM public.staff_sessions s JOIN public.staff_accounts a ON a.name = s.staff_name
      WHERE s.token = $1 AND s.expires_at > NOW() AND a.active IS TRUE LIMIT 1`, [token]);
    if (!session.rowCount) return send(res, 401, {error: 'Your sign-in session expired.'});
    if (!session.rows[0].allowed) return send(res, 403, {error: 'Dashboard permission is required.'});
    const result = await pool.query(`
      SELECT COALESCE(NULLIF(BTRIM(job_ref), ''), BTRIM(job), '') AS job,
             COALESCE(tool_id, asset_id) AS asset_id, COALESCE(tool_name, asset_name) AS asset,
             COALESCE(tech, holder) AS assignee, COALESCE(timestamp, created_at) AS allocated_at
      FROM public.activity_logs
      WHERE UPPER(BTRIM(action)) IN ('SIGN OUT', 'SIGN-OUT', 'CHECK OUT', 'CHECK-OUT')
        AND COALESCE(timestamp, created_at) >=
          (COALESCE($2::date::timestamp, date_trunc($1::text, NOW() AT TIME ZONE 'Africa/Johannesburg')) AT TIME ZONE 'Africa/Johannesburg')
        AND ($3::date IS NULL OR COALESCE(timestamp, created_at) < (($3::date + 1)::timestamp AT TIME ZONE 'Africa/Johannesburg'))
        AND COALESCE(timestamp, created_at) <= NOW()
      ORDER BY allocated_at DESC, id DESC`, [custom ? null : period, from, to]);
    const rows = result.rows.map(row => ({
      ...row, job: row.job.replace(/\s+(?:\(\d+d\)|\[Start: [\d.,\s]+ km\])$/i, '').trim()
    }));
    return send(res, 200, {rows});
  } catch {
    return send(res, 500, {error: 'Could not load allocation history.'});
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true });
  if (req.method === 'POST' && req.url === '/submit') return handleSubmit(req, res);
  if (req.method === 'POST' && req.url === '/unsigned-pdf') return handleSubmit(req, res, true);
  if (req.method === 'GET' && req.url.split('?')[0] === '/allocations') {
    const params = new URL(req.url, 'http://localhost').searchParams;
    return handleAllocationOverview(req, res, {period: params.get('period'), from: params.get('from'), to: params.get('to')});
  }
  if (req.method === 'GET' && req.url.split('?')[0] === '/cartrack/status') {
    const vehicleId = new URL(req.url, 'http://localhost').searchParams.get('vehicle') || 'UG-VEH-104';
    if (vehicleId.length > 100) return send(res, 400, {error: 'Invalid vehicle ID.'});
    const week = new URL(req.url, 'http://localhost').searchParams.get('week');
    return handleCartrackStatus(req, res, vehicleId, week);
  }
  if (req.method === 'GET' && req.url === '/history') return handleHistory(req, res);
  if (req.method === 'GET') {
    const route = req.url.split('?')[0];
    if (route === '/download') {
      const id = new URL(req.url, 'http://localhost').searchParams.get('id');
      if (!id || id.length > 120) return send(res, 400, { error: 'Job card reference is missing or invalid.' });
      return handleHistory(req, res, id);
    }
    if (route === '/technical-data' || route === '/technical-data/download') {
      return handleTechnicalData(req, res, new URL(req.url, 'http://localhost'));
    }
  }
  send(res, 404, { error: 'Not found' });
});

server.listen(3000, '0.0.0.0', () => console.log('Job card service listening on port 3000'));
process.on('SIGTERM', async () => { server.close(); await pool.end(); });

