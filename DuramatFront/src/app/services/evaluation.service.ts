import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Injectable, signal } from '@angular/core';
import { Observable } from 'rxjs';

export interface ClimatePayload {
  temperature_c: number;
  relative_humidity: number;
  co2_ppm: number;
}

export interface MaterialEvaluationItem {
  rank: number;
  material: string;
  score: number;
  topsis_ci: number;
  wlc_score: number;
  life_years: number;
  annualized_co2: number;
  annualized_energy: number;
  technical_performance: number;
  co2: number;
  energy: number;
  lcc_cost: number;
  health_ecosystems: number;
  contribution: Record<string, number>;
}

export interface DecisionNodeEvaluation {
  name: string;
  description: string;
  scores: Record<string, number>;
  normalized_scores?: Record<string, number>;
  unit?: string;
}

export interface EvaluationResponse {
  status: string;
  message: string;
  climate: ClimatePayload;
  ranking: MaterialEvaluationItem[];
  top_material: string | null;
  score_gap_percent: number | null;
  decision_tree_text: string | null;
  decision_nodes: DecisionNodeEvaluation[];
  aggregation: string;
  weights: Record<string, number>;
}

export interface EvaluationProgressEvent {
  type: 'progress';
  step: number;
  label: string;
}

export type EvaluationStreamEvent =
  | EvaluationProgressEvent
  | { type: 'result'; data: EvaluationResponse }
  | { type: 'error'; detail: string };

/** Error con la misma forma (`status`, `error`) que un HttpErrorResponse. */
export class EvaluationStreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly error: unknown,
  ) {
    super(message);
  }
}

@Injectable({ providedIn: 'root' })
export class EvaluationService {
  private readonly resultSignal = signal<EvaluationResponse | null>(null);
  readonly result = this.resultSignal.asReadonly();

  constructor(private readonly http: HttpClient) {}

  evaluate(file: File, climate: ClimatePayload, aggregation = 'topsis'): Observable<EvaluationResponse> {
    const formData = this.buildFormData(file, climate, aggregation);
    return this.http.post<EvaluationResponse>(this.buildUrl('/api/evaluate'), formData, {
      headers: new HttpHeaders({ Accept: 'application/json' }),
    });
  }

  /**
   * Igual que `evaluate`, pero consume `/api/evaluate/stream` (NDJSON) e invoca
   * `onProgress` cada vez que el backend inicia un paso del cálculo.
   */
  async evaluateWithProgress(
    file: File,
    climate: ClimatePayload,
    onProgress: (event: EvaluationProgressEvent) => void | Promise<void>,
    aggregation = 'topsis',
  ): Promise<EvaluationResponse> {
    const response = await fetch(this.buildUrl('/api/evaluate/stream'), {
      method: 'POST',
      body: this.buildFormData(file, climate, aggregation),
      headers: { Accept: 'application/x-ndjson' },
    });

    if (!response.ok || !response.body) {
      const body = await response.json().catch(() => null);
      throw new EvaluationStreamError(
        body?.detail || body?.message || `Error ${response.status} al evaluar el archivo.`,
        response.status,
        body,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let result: EvaluationResponse | null = null;

    const handleLine = async (line: string) => {
      if (!line.trim()) {
        return;
      }
      const event = JSON.parse(line) as EvaluationStreamEvent;
      if (event.type === 'progress') {
        await onProgress(event);
      } else if (event.type === 'result') {
        result = event.data;
      } else if (event.type === 'error') {
        throw new EvaluationStreamError(event.detail, response.status, event);
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        await handleLine(line);
      }
      if (done) {
        await handleLine(buffer);
        break;
      }
    }

    if (!result) {
      throw new EvaluationStreamError('La evaluación terminó sin devolver resultados.', response.status, null);
    }
    return result;
  }

  private buildFormData(file: File, climate: ClimatePayload, aggregation: string): FormData {
    const formData = new FormData();
    formData.append('file', file, file.name);
    formData.append('temperature_c', String(climate.temperature_c));
    formData.append('relative_humidity', String(climate.relative_humidity));
    formData.append('co2_ppm', String(climate.co2_ppm));
    formData.append('aggregation', aggregation);
    return formData;
  }

  private buildUrl(path: string): string {
    // Allow runtime configuration of API base URL via global `API_BASE_URL`.
    // If unset, use relative path so the app can be proxied or served from the same origin.
    const apiBase = (window as any).API_BASE_URL || '';
    return apiBase ? `${apiBase.replace(/\/+$/, '')}${path}` : path;
  }

  setResult(result: EvaluationResponse): void {
    this.resultSignal.set(result);
  }

  clear(): void {
    this.resultSignal.set(null);
  }
}
