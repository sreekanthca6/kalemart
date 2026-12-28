// Bilingual (FR/EN) purchase order PDF attached to every order email.
const PDFDocument = require('pdfkit');
const { localDate } = require('./schedule');

const money = n => `$${Number(n || 0).toFixed(2)}`;

function buildPoPdf({ po, supplier, lines, company }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 50, info: { Title: `${po.po_number}`, Author: company.legalName || company.storeName } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 50, right = doc.page.width - 50, width = right - left;
    const grey = '#555555';

    // Header: buyer on the left, PO box on the right
    doc.font('Helvetica-Bold').fontSize(16).text(company.storeName || company.legalName || '', left, 50, { width: 300 });
    doc.font('Helvetica').fontSize(9).fillColor(grey);
    if (company.legalName && company.legalName !== company.storeName) doc.text(company.legalName, { width: 300 });
    if (company.mailingAddress) doc.text(company.mailingAddress, { width: 300 });
    if (company.phone) doc.text(company.phone, { width: 300 });
    const taxIds = [company.gstNumber && `TPS/GST ${company.gstNumber}`, company.qstNumber && `TVQ/QST ${company.qstNumber}`].filter(Boolean);
    if (taxIds.length) doc.text(taxIds.join(' · '), { width: 300 });

    doc.fillColor('#000000').font('Helvetica-Bold').fontSize(14)
      .text('BON DE COMMANDE', right - 200, 50, { width: 200, align: 'right' })
      .fontSize(10).font('Helvetica').text('PURCHASE ORDER', { width: 200, align: 'right' })
      .moveDown(0.5).font('Helvetica-Bold').fontSize(12).text(po.po_number, { width: 200, align: 'right' })
      .font('Helvetica').fontSize(9)
      .text(`Date: ${localDate(po.created_at)}`, { width: 200, align: 'right' });
    if (po.expected_date) doc.text(`Livraison / Delivery: ${localDate(po.expected_date)}`, { width: 200, align: 'right' });

    // Supplier + ship-to blocks
    let y = 150;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(grey).text('FOURNISSEUR / SUPPLIER', left, y).text('LIVRER À / SHIP TO', left + width / 2, y);
    doc.font('Helvetica').fontSize(10).fillColor('#000000');
    doc.text([supplier.name, supplier.account_number && `Compte / Account: ${supplier.account_number}`, supplier.order_email].filter(Boolean).join('\n'), left, y + 13, { width: width / 2 - 10 });
    doc.text([company.storeName, company.storeAddress].filter(Boolean).join('\n'), left + width / 2, y + 13, { width: width / 2 });

    // Line table
    y = 225;
    const cols = [
      { h: 'Article / Item', w: 0.46 }, { h: 'Code fourn. / SKU', w: 0.16 }, { h: 'Caisses / Cases', w: 0.12, a: 'right' },
      { h: 'Prix / Price', w: 0.12, a: 'right' }, { h: 'Total', w: 0.14, a: 'right' },
    ];
    const drawRow = (cells, bold) => {
      let x = left;
      const h = Math.max(...cells.map((c, i) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).heightOfString(String(c), { width: cols[i].w * width - 6 })));
      if (y + h > doc.page.height - 90) { doc.addPage(); y = 50; }
      cells.forEach((c, i) => {
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).text(String(c), x + 3, y, { width: cols[i].w * width - 6, align: cols[i].a || 'left' });
        x += cols[i].w * width;
      });
      y += h + 6;
      doc.moveTo(left, y - 3).lineTo(right, y - 3).strokeColor('#dddddd').lineWidth(0.5).stroke();
    };
    drawRow(cols.map(c => c.h), true);
    let total = 0, priced = true;
    for (const l of lines) {
      const cost = Number(l.unit_cost);
      if (!(cost > 0)) priced = false;
      total += l.qty * cost;
      drawRow([
        l.description + (l.case_pack > 1 ? ` (caisse de / case of ${l.case_pack})` : ''),
        l.supplier_sku || '',
        l.qty,
        cost > 0 ? money(cost) : '—',
        cost > 0 ? money(l.qty * cost) : '—',
      ]);
    }
    if (priced) {
      doc.font('Helvetica-Bold').fontSize(10)
        .text(`Total avant taxes / before tax: ${money(total)}`, left, y + 4, { width, align: 'right' });
      y += 22;
    }

    doc.font('Helvetica').fontSize(9).fillColor(grey);
    const notes = [
      po.note && `Note: ${po.note}`,
      `Veuillez indiquer ${po.po_number} sur la facture. / Please show ${po.po_number} on your invoice.`,
      'Merci de confirmer la commande par courriel. / Please confirm this order by email.',
    ].filter(Boolean);
    doc.text(notes.join('\n'), left, y + 10, { width });
    doc.end();
  });
}

module.exports = { buildPoPdf };
