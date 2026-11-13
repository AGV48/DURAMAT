import { CommonModule } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ExcelDataService } from '../../services/excel-data.service';
import { EvaluationService } from '../../services/evaluation.service';
import { PdfReportService } from '../../services/pdf-report.service';

type ChartView = 'bars' | 'horizontal' | 'columns' | 'pie' | 'radar';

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

const COLUMN_CHART = { width: 640, height: 300, top: 24, right: 12, bottom: 36, left: 44 };
const PIE_CHART = { size: 240, radius: 112 };
const RADAR_CHART = { size: 360, radius: 125 };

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
      id: 'bars',
      label: 'Barras',
      description: 'Cada barra es proporcional al puntaje del material respecto al ganador.',
    },
    {
      id: 'horizontal',
      label: 'Barras horizontales',
      description: 'Puntaje final sobre una escala fija de 0 a 1, ordenado por ranking.',
    },
    {
      id: 'columns',
      label: 'Columnas',
      description: 'Puntaje final en columnas verticales sobre una escala de 0 a 1.',
    },
    {
      id: 'pie',
      label: 'Torta',
      description: 'Participación de cada material en la suma total de puntajes (puntaje / suma).',
    },
    {
      id: 'radar',
      label: 'Radar',
      description: 'Cada eje es un material; cuanto más lejos del centro, mayor puntaje (0 a 1).',
    },
  ];
  readonly activeView = signal<ChartView>('bars');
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

  readonly relativeBars = computed(() => {
    const scores = this.finalScores();
    const maximum = Math.max(...scores.map((item) => Math.abs(item.score)), 1e-9);
    return scores.map((item) => ({ ...item, width: (Math.abs(item.score) / maximum) * 100 }));
  });

  readonly columnChart = computed(() => {
    const { width, height, top, right, bottom, left } = COLUMN_CHART;
    const plotWidth = width - left - right;
    const plotHeight = height - top - bottom;
    const scores = this.finalScores();
    const band = plotWidth / Math.max(scores.length, 1);
    const barWidth = Math.min(band * 0.6, 56);
    const baseline = top + plotHeight;
    return {
      width,
      height,
      left,
      right: width - right,
      baseline,
      gridLines: this.ticks.map((tick) => ({
        value: tick,
        y: top + plotHeight * (1 - tick),
      })),
      columns: scores.map((item, index) => {
        const value = this.clamp01(item.score);
        const barHeight = plotHeight * value;
        const x = left + band * index + (band - barWidth) / 2;
        const y = baseline - barHeight;
        return {
          ...item,
          x,
          y,
          centerX: x + barWidth / 2,
          path: this.roundedTopRect(x, y, barWidth, barHeight, 4),
        };
      }),
    };
  });

  readonly pieChart = computed(() => {
    const { size, radius } = PIE_CHART;
    const center = size / 2;
    let angle = -Math.PI / 2;
    const slices = this.finalScores()
      .filter((item) => item.share > 0)
      .map((item) => {
        const start = angle;
        const sweep = item.share * Math.PI * 2;
        angle += sweep;
        return { ...item, path: this.arcPath(center, center, radius, start, start + sweep) };
      });
    return { size, center, radius, slices, full: slices.length === 1 };
  });

  readonly radarChart = computed(() => {
    const { size, radius } = RADAR_CHART;
    const center = size / 2;
    const scores = this.finalScores();
    const count = scores.length;
    const angleAt = (index: number) => -Math.PI / 2 + (index * Math.PI * 2) / Math.max(count, 1);
    const pointAt = (index: number, value: number) => ({
      x: center + Math.cos(angleAt(index)) * radius * value,
      y: center + Math.sin(angleAt(index)) * radius * value,
    });
    const points = scores.map((item, index) => ({ ...item, ...pointAt(index, this.clamp01(item.score)) }));
    return {
      size,
      center,
      enabled: count >= 3,
      rings: this.ticks
        .filter((tick) => tick > 0)
        .map((tick) => ({
          value: tick,
          labelY: center - radius * tick,
          points: scores.map((_, index) => pointAt(index, tick)).map((p) => `${p.x},${p.y}`).join(' '),
        })),
      axes: scores.map((item, index) => {
        const end = pointAt(index, 1);
        const label = pointAt(index, 1.14);
        const cos = Math.cos(angleAt(index));
        return {
          rank: item.rank,
          x: end.x,
          y: end.y,
          labelX: label.x,
          labelY: label.y,
          anchor: Math.abs(cos) < 0.2 ? 'middle' : cos > 0 ? 'start' : 'end',
        };
      }),
      polygon: points.map((p) => `${p.x},${p.y}`).join(' '),
      points,
    };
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

  private clamp01(value: number): number {
    return Math.min(Math.max(value, 0), 1);
  }

  private roundedTopRect(x: number, y: number, width: number, height: number, radius: number): string {
    if (height <= 0) {
      return '';
    }
    const r = Math.min(radius, width / 2, height);
    return [
      `M${x},${y + height}`,
      `V${y + r}`,
      `Q${x},${y} ${x + r},${y}`,
      `H${x + width - r}`,
      `Q${x + width},${y} ${x + width},${y + r}`,
      `V${y + height}`,
      'Z',
    ].join(' ');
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
