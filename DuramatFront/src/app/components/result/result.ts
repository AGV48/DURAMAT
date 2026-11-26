import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ExcelDataService } from '../../services/excel-data.service';
import { EvaluationService } from '../../services/evaluation.service';
import { PdfReportService } from '../../services/pdf-report.service';

type ChartView = 'horizontal' | 'pie';

interface FinalScore {
  material: string;
  shortName: string;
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

  readonly chartViews: { id: ChartView; label: string; description: string }[] = [
    {
      id: 'horizontal',
      label: 'Barras horizontales',
      description: 'Puntaje final sobre una escala fija de 0 a 1, ordenado por ranking.',
    },
    {
      id: 'pie',
      label: 'Torta',
      description: 'Participación de cada material en la suma total de puntajes (puntaje / suma).',
    },
  ];
  readonly activeView = signal<ChartView>('horizontal');
  readonly activeDescription = computed(
    () => this.chartViews.find((view) => view.id === this.activeView())?.description ?? '',
  );
  readonly tooltip = signal<ChartTooltip | null>(null);
  readonly ticks = [0, 0.25, 0.5, 0.75, 1];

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
          shortName: this.shortName(item.material),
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
      const small = item.share < PIE_SMALL_SHARE;
      const labelRadius = slicesCount === 1 ? 0 : radius * (small ? 0.72 : 0.62);
      return {
        ...item,
        path: this.arcPath(center, center, radius, start, start + sweep),
        labelX: center + labelRadius * Math.cos(mid),
        labelY: center + labelRadius * Math.sin(mid),
        labelColor: this.labelColor(item.color),
        small,
      };
    });
    return { size, center, radius, slices, full: slices.length === 1 };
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

  private shortName(name: string): string {
    const base = name.split(/\s\(|:|\s[–-]\s/)[0].trim() || name;
    return base.length > 34 ? `${base.slice(0, 32).trimEnd()}…` : base;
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
