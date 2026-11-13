import { Injectable } from '@angular/core';
import { EvaluationResponse } from './evaluation.service';

const BRAND_GREEN: [number, number, number] = [45, 111, 87];
const TEXT_MUTED: [number, number, number] = [93, 90, 80];

const LEVEL_NOTES: Record<string, string> = {
  '1': 'Promedio de los criterios normalizados con min-max direccional (1 = mejor desempeño).',
  '2': 'Vida útil normalizada con min-max: mayor vida útil = 1.',
  '3': 'CO2 anualizado normalizado con min-max: menor impacto anual = 1.',
  '4': 'Puntaje final del método de agregación (ya está en escala 0–1).',
};

/** Las fuentes estándar de PDF solo cubren Latin-1: se reemplazan subíndices y similares. */
function pdfText(value: string): string {
  return value
    .replace(/₂/g, '2')
    .replace(/ᵢ/g, 'i')
    .replace(/[^\x00-\xFF–—•…]/g, '');
}

@Injectable({ providedIn: 'root' })
export class PdfReportService {
  async download(result: EvaluationResponse, sourceFileName: string | null): Promise<void> {
    const [{ jsPDF }, { autoTable }] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);

    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const margin = 48;
    let cursorY = margin;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    doc.setTextColor(24, 57, 45);
    doc.text('Resultado de la evaluación de materiales', margin, cursorY);
    cursorY += 22;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(...TEXT_MUTED);
    const summary = [
      `Archivo: ${sourceFileName || 'Sin nombre'}`,
      `Fecha: ${new Date().toLocaleString('es-CO')}`,
      `Método de agregación: ${result.aggregation.toUpperCase()}`,
      `Material ganador: ${result.top_material ?? 'Sin resultado'}`,
    ];
    for (const line of summary) {
      const wrapped = doc.splitTextToSize(pdfText(line), pageWidth - margin * 2);
      doc.text(wrapped, margin, cursorY);
      cursorY += 14 * wrapped.length;
    }
    cursorY += 10;

    const levels = result.decision_nodes.filter((node) => /^Nivel\s+\d+/i.test(node.name));
    for (const node of levels) {
      const match = node.name.match(/^Nivel\s+(\d+)\s*:?\s*(.*)$/i);
      const levelNumber = match?.[1] ?? '';
      const levelName = match?.[2] || node.name;
      const normalized = node.normalized_scores ?? {};
      const hasRawValue = Boolean(node.unit);

      const rows = Object.entries(normalized)
        .sort(([, a], [, b]) => b - a)
        .map(([material, value]) => {
          const row = [pdfText(material)];
          if (hasRawValue) {
            row.push((node.scores[material] ?? 0).toFixed(2));
          }
          row.push(value.toFixed(4));
          return row;
        });

      const head = ['Material'];
      if (hasRawValue) {
        head.push(pdfText(`Valor (${node.unit})`));
      }
      head.push('Puntaje normalizado (0–1)');

      // Evita dejar el título del nivel huérfano al final de la página.
      if (cursorY > doc.internal.pageSize.getHeight() - 140) {
        doc.addPage();
        cursorY = margin;
      }

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(13);
      doc.setTextColor(24, 57, 45);
      doc.text(pdfText(`Nivel ${levelNumber}: ${levelName}`), margin, cursorY);
      cursorY += 14;

      const note = LEVEL_NOTES[levelNumber];
      if (note) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(...TEXT_MUTED);
        doc.text(pdfText(note), margin, cursorY);
        cursorY += 8;
      }

      autoTable(doc, {
        startY: cursorY,
        margin: { left: margin, right: margin },
        head: [head],
        body: rows,
        theme: 'grid',
        styles: { font: 'helvetica', fontSize: 9, cellPadding: 5, valign: 'middle' },
        headStyles: { fillColor: BRAND_GREEN, textColor: 255, fontStyle: 'bold' },
        alternateRowStyles: { fillColor: [246, 243, 234] },
        columnStyles: hasRawValue
          ? { 1: { halign: 'right', cellWidth: 110 }, 2: { halign: 'right', cellWidth: 140 } }
          : { 1: { halign: 'right', cellWidth: 140 } },
      });

      cursorY = ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? cursorY) + 26;
    }

    const safeName = (sourceFileName || 'evaluacion').replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '_');
    doc.save(`resultado_${safeName}.pdf`);
  }
}
