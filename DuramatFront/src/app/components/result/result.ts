import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ExcelDataService } from '../../services/excel-data.service';
import { EvaluationService } from '../../services/evaluation.service';
import { PdfReportService } from '../../services/pdf-report.service';

const WEIGHT_LABELS: Record<string, string> = {
  co2: 'CO₂',
  energy: 'Energía',
  health_ecosystems: 'Salud y ecosistemas',
  lcc_cost: 'Costo de ciclo de vida (LCC)',
  technical_performance: 'Desempeño técnico',
};

interface FinalScore {
  material: string;
  displayName: string;
  rank: number;
  score: number;
  share: number;
  color: string;
}

interface ChartTooltip {
  material: string;
  rank: number;
  score: number;
  share: number;
  x: number;
  y: number;
}

// Paleta categórica validada (CVD y visión normal) para hasta 8 materiales.
// El color sigue al material (orden de entrada), nunca a su posición en el ranking.
const CATEGORICAL_PALETTE = [
  '#2a78d6',
  '#eb6834',
  '#1baf7a',
  '#eda100',
  '#e87ba4',
  '#008300',
  '#6250d6',
  '#e34948',
];
const OVERFLOW_COLOR = '#8a877d';

const PIE_CHART = { size: 360, radius: 170 };
// Por debajo de esta participación la etiqueta se reduce para que quepa en la porción.
const PIE_SMALL_SHARE = 0.09;
// Por debajo de esta participación la etiqueta no cabe en la porción: se dibuja afuera con una línea guía.
const PIE_OUTSIDE_SHARE = 0.065;
// Margen extra del lienzo para que quepan las etiquetas externas.
const PIE_OUTSIDE_PADDING = 56;

@Component({
  selector: 'app-result',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './result.html',
  styleUrl: './result.css',
})
export class Result {
  private readonly excelDataService = inject(ExcelDataService);
  private readonly evaluationService = inject(EvaluationService);
  private readonly pdfReportService = inject(PdfReportService);

  readonly isDownloading = signal(false);

  readonly fileName = this.excelDataService.fileName;
  readonly materials = this.excelDataService.materials;
  readonly criteria = this.excelDataService.criteria;
  readonly hasData = this.excelDataService.hasData;
  readonly evaluationResult = this.evaluationService.result;
  readonly topMaterial = computed(() => this.evaluationResult()?.top_material ?? 'Sin resultado');

  readonly chartDescription =
    'Participación de cada material en la suma total de puntajes (puntaje / suma).';
  readonly tooltip = signal<ChartTooltip | null>(null);

  readonly finalScores = computed<FinalScore[]>(() => {
    const result = this.evaluationResult();
    if (!result?.ranking?.length) {
      return [];
    }
    // El primer nodo conserva el orden original de los materiales del Excel.
    const inputOrder = Object.keys(result.decision_nodes?.[0]?.scores ?? {});
    const total = result.ranking.reduce((sum, item) => sum + Math.max(item.score, 0), 0);
    return [...result.ranking]
      .sort((a, b) => a.rank - b.rank)
      .map((item) => {
        const index = inputOrder.indexOf(item.material);
        const colorIndex = index >= 0 ? index : item.rank - 1;
        return {
          material: item.material,
          displayName: this.displayName(item.material),
          rank: item.rank,
          score: item.score,
          share: total > 0 ? Math.max(item.score, 0) / total : 0,
          color: CATEGORICAL_PALETTE[colorIndex] ?? OVERFLOW_COLOR,
        };
      });
  });

  readonly pieChart = computed(() => {
    const { size, radius } = PIE_CHART;
    const center = size / 2;
    let angle = -Math.PI / 2;
    const visible = this.finalScores().filter((item) => item.share > 0);
    const slicesCount = visible.length;
    const slices = visible.map((item) => {
      const start = angle;
      const sweep = item.share * Math.PI * 2;
      angle += sweep;
      const mid = start + sweep / 2;
      const cos = Math.cos(mid);
      const sin = Math.sin(mid);
      const outside = slicesCount > 1 && item.share < PIE_OUTSIDE_SHARE;
      const small = outside || item.share < PIE_SMALL_SHARE;
      const labelRadius = slicesCount === 1 ? 0 : outside ? radius + 22 : radius * (small ? 0.72 : 0.62);
      return {
        ...item,
        path: this.arcPath(center, center, radius, start, start + sweep),
        labelX: center + labelRadius * cos,
        labelY: center + labelRadius * sin,
        labelColor: outside ? '#37372f' : this.labelColor(item.color),
        small,
        outside,
        // Línea guía: desde el borde de la porción hasta junto a la etiqueta.
        leader: outside
          ? {
              x1: center + radius * 0.92 * cos,
              y1: center + radius * 0.92 * sin,
              x2: center + (radius + 14) * cos,
              y2: center + (radius + 14) * sin,
            }
          : null,
        // La etiqueta externa se alinea hacia afuera según el lado de la torta en que queda.
        anchor: !outside || Math.abs(cos) < 0.35 ? 'middle' : cos > 0 ? 'start' : 'end',
        // Desplazamiento vertical de la primera de las tres líneas (rango, %, puntaje), para centrarlas;
        // afuera, arriba crece hacia arriba y abajo hacia abajo.
        firstDy: !outside ? (small ? '-1em' : '-0.75em') : sin < -0.35 ? '-2.4em' : sin > 0.35 ? '0.1em' : '-1em',
      };
    });
    const padding = slices.some((slice) => slice.outside) ? PIE_OUTSIDE_PADDING : 0;
    const viewBox = `${-padding} ${-padding} ${size + padding * 2} ${size + padding * 2}`;
    return { size, center, radius, slices, viewBox, full: slices.length === 1 };
  });

  async downloadPdf(): Promise<void> {
    const result = this.evaluationResult();
    if (!result || this.isDownloading()) {
      return;
    }
    this.isDownloading.set(true);
    try {
      await this.pdfReportService.download(result, this.fileName());
    } catch (error) {
      console.error('No se pudo generar el PDF', error);
    } finally {
      this.isDownloading.set(false);
    }
  }

  showTooltip(event: MouseEvent, item: FinalScore): void {
    const stage = (event.currentTarget as Element | null)?.closest('.chart-stage');
    if (!stage) {
      return;
    }
    const bounds = stage.getBoundingClientRect();
    this.tooltip.set({
      material: item.material,
      rank: item.rank,
      score: item.score,
      share: item.share,
      x: Math.min(event.clientX - bounds.left + 14, bounds.width - 230),
      y: event.clientY - bounds.top + 14,
    });
  }

  hideTooltip(): void {
    this.tooltip.set(null);
  }

  /** Nombre del material sin la descripción entre paréntesis. */
  private displayName(name: string): string {
    return name.split('(')[0].trim() || name;
  }

  weightLabel(key: string): string {
    return WEIGHT_LABELS[key] ?? key;
  }

  /** Elige texto oscuro o blanco según cuál contraste más con el color de la porción (WCAG). */
  private labelColor(hex: string): string {
    const channel = (offset: number) => {
      const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
    const contrastWithWhite = 1.05 / (luminance + 0.05);
    const contrastWithDark = (luminance + 0.05) / 0.05;
    return contrastWithDark >= contrastWithWhite ? '#111111' : '#ffffff';
  }

  private arcPath(cx: number, cy: number, r: number, start: number, end: number): string {
    const startX = cx + r * Math.cos(start);
    const startY = cy + r * Math.sin(start);
    const endX = cx + r * Math.cos(end);
    const endY = cy + r * Math.sin(end);
    const largeArc = end - start > Math.PI ? 1 : 0;
    return `M${cx},${cy} L${startX},${startY} A${r},${r} 0 ${largeArc} 1 ${endX},${endY} Z`;
  }
}
