import { CommonModule } from '@angular/common';
import { Component, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ExcelDataService } from '../../services/excel-data.service';
import { EvaluationService } from '../../services/evaluation.service';

/** Tiempo mínimo que se muestra cada paso, para que el usuario alcance a leerlo. */
const MIN_STEP_VISIBLE_MS = 450;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

@Component({
  selector: 'app-home',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './home.html',
  styleUrl: './home.css',
})
export class Home {
  readonly processingSteps = [
    { step: 1, label: 'Normalizando datos' },
    { step: 2, label: 'Calculando ciclo de vida' },
    { step: 3, label: 'Integrando LCA con MCDM' },
    { step: 4, label: 'Calculando ranking' },
  ];
  /** Paso que el backend está ejecutando (0 = aún no inicia). */
  readonly currentStep = signal(0);
  readonly loadingFile = signal(false);
  readonly errorMessage = signal('');
  temp = 24;
  humidity = 75;
  co2 = 420;

  constructor(
    private readonly excelDataService: ExcelDataService,
    private readonly evaluationService: EvaluationService,
    private readonly router: Router,
  ) {}

  async onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    this.errorMessage.set('');

    if (!file) {
      return;
    }

    this.loadingFile.set(true);
    this.currentStep.set(0);
    let lastStepShownAt = 0;

    try {
      await this.excelDataService.loadWorkbook(file);
      const response = await this.evaluationService.evaluateWithProgress(
        file,
        {
          temperature_c: Number(this.temp),
          relative_humidity: Number(this.humidity),
          co2_ppm: Number(this.co2),
        },
        async ({ step }) => {
          if (lastStepShownAt) {
            await wait(MIN_STEP_VISIBLE_MS - (Date.now() - lastStepShownAt));
          }
          this.currentStep.set(step);
          lastStepShownAt = Date.now();
        },
      );
      if (lastStepShownAt) {
        await wait(MIN_STEP_VISIBLE_MS - (Date.now() - lastStepShownAt));
      }

      if (response.decision_tree_text) {
        console.log('Arbol de decision (API):\n' + response.decision_tree_text);
      }

      this.evaluationService.setResult(response);
      await this.router.navigate(['/result']);
    } catch (error: any) {
      const responseBody = error?.error;
      const validationDetails = Array.isArray(responseBody?.errors)
        ? responseBody.errors
            .map((item: any) => `${item.loc?.join('.') ?? 'request'}: ${item.msg ?? 'invalid value'}`)
            .join(' | ')
        : '';
      const serverDetail = responseBody?.detail || responseBody?.message || validationDetails;
      console.error('Evaluation request failed', {
        status: error?.status,
        url: error?.url,
        response: responseBody,
      });
      this.errorMessage.set(
        typeof serverDetail === 'string' && serverDetail
          ? serverDetail
          : error instanceof Error
            ? error.message
            : 'No se pudo leer el archivo Excel.',
      );
      this.excelDataService.clear();
      this.evaluationService.clear();
    } finally {
      this.loadingFile.set(false);
      this.currentStep.set(0);
      input.value = '';
    }
  }

  evaluateModel() {
    // se reutiliza el flujo de evaluación del archivo cargado
  }
}
