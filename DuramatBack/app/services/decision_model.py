from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np

# Pasos del cálculo que se reportan al cliente en tiempo real.
PROGRESS_STEPS = (
    (1, "Normalizando datos"),
    (2, "Calculando ciclo de vida"),
    (3, "Integrando LCA con MCDM"),
    (4, "Calculando ranking"),
)
ProgressCallback = Callable[[int, str], None]


MODEL_CRITERIA = ("co2", "energy", "technical_performance", "lcc_cost", "health_ecosystems")
CRITERIA_DIRECTION = {
    "co2": "min",
    "energy": "min",
    "technical_performance": "max",
    "lcc_cost": "min",
    "health_ecosystems": "min",
}
ANNUALIZED_MAP = {"co2": "annualized_co2", "energy": "annualized_energy"}
# Pesos del corpus verificado (N = 34 fuentes; conteos 30, 15, 21, 12, 9):
# w = 0,40·M1 + 0,30·M2 + 0,30·M3, con M2 por el método de pesos por entropía de Shannon
# (e_j = ln n_j / ln N; M2_j = (1 − e_j) / Σ(1 − e_k)). Coinciden con la hoja «5. Peso Final Combinado».
def criteria_weights(counts=(30, 15, 21, 12, 9), n_sources=34, combo=(0.4, 0.3, 0.3)):
    n = np.asarray(counts, dtype=float)
    m1 = n / n.sum()
    e = np.log(n) / np.log(n_sources)
    m2 = (1 - e) / (1 - e).sum()
    m3 = m1  # AHP con razones exactas de frecuencia: igual a M1
    w = combo[0] * m1 + combo[1] * m2 + combo[2] * m3
    return {k: float(v) for k, v in zip(MODEL_CRITERIA, w)}


DEFAULT_WEIGHTS = criteria_weights()  # co2 0.2513, energy 0.1854, technical 0.2070, lcc 0.1789, health 0.1775
# Columna opcional de la matriz con la vida útil de referencia (años) de cada material.
SERVICE_LIFE_KEY = "service_life"
# Factores del método factorial de la ISO 15686-1.
FACTOR_KEYS = ("A", "B", "C", "D", "E", "F", "G")


@dataclass
class DecisionNode:
    name: str
    description: str = ""
    criteria: dict[str, float] = field(default_factory=dict)
    score_by_material: dict[str, float] = field(default_factory=dict)
    children: list["DecisionNode"] = field(default_factory=list)
    # Puntaje del nivel llevado a 0–1 (1 = mejor) y unidad del valor original.
    normalized_scores: dict[str, float] = field(default_factory=dict)
    unit: str = ""

    def add_child(self, child: "DecisionNode") -> None:
        self.children.append(child)


@dataclass
class DecisionModelEngine:
    """Motor MCDM-LCA.

    Nivel 2: vida útil por el método factorial de la ISO 15686-1,
    L_i = RSL_i · Π f_k,i  (k = A…G).

    Prioridad de la vida útil de referencia RSL_i:
      1) columna ``service_life`` de la matriz (años, una por material);
      2) diccionario ``service_lives`` {material: años};
      3) ``reference_life`` común (50 años, vida útil de diseño indicativa EN 1990).
    ``service_factors`` {material: {"A": 1.0, ..., "G": 1.0}} es opcional (por defecto, 1).
    """

    reference_life: float = 50.0
    service_lives: dict[str, float] | None = None
    service_factors: dict[str, dict[str, float]] | None = None
    aggregation: str = "topsis"
    use_annualized: bool = True

    # [CORRECCIÓN 5]
    def _prepare_weights(self, weights: dict[str, float] | None) -> dict[str, float]:
        prepared = dict(DEFAULT_WEIGHTS if weights is None else weights)
        unknown = set(prepared) - set(MODEL_CRITERIA)
        if unknown:
            raise ValueError(f"Pesos desconocidos: {', '.join(sorted(unknown))}.")
        if any(value < 0 for value in prepared.values()):
            raise ValueError("Los pesos no pueden ser negativos.")
        total = sum(prepared.values())
        if abs(total - 1.0) > 0.01 or total <= 0:
            raise ValueError("La suma de los pesos debe diferir de 1.0 como máximo en 0.01.")
        return {criterion: value / total for criterion, value in prepared.items()}

    # [CORRECCIÓN 6]
    def validate_inputs(self, matrix: dict[str, list[float]], material_names: list[str]) -> None:
        if not matrix:
            raise ValueError("La matriz de criterios está vacía.")
        if not material_names:
            raise ValueError("Debe existir al menos un material.")
        relevant = {key: values for key, values in matrix.items() if key in MODEL_CRITERIA}
        if not relevant:
            raise ValueError("La matriz no contiene criterios del modelo.")
        expected = len(material_names)
        for criterion, values in relevant.items():
            if len(values) != expected:
                raise ValueError(f"El criterio '{criterion}' no coincide con la cantidad esperada de materiales.")
            for index, value in enumerate(values):
                material = material_names[index]
                if value is None:
                    raise ValueError(f"El valor de '{criterion}' para '{material}' no puede ser nulo.")
                try:
                    converted = float(value)
                except (TypeError, ValueError) as exc:
                    raise ValueError(f"El valor de '{criterion}' para '{material}' no es numérico.") from exc
                if not np.isfinite(converted):
                    raise ValueError(f"El valor de '{criterion}' para '{material}' no es válido.")
                values[index] = converted
                if criterion in {"co2", "energy", "lcc_cost", "health_ecosystems"} and converted < 0:
                    raise ValueError(f"El criterio '{criterion}' para '{material}' debe ser >= 0.")
                if criterion == "technical_performance" and not 0 <= converted <= 10:
                    raise ValueError(f"El criterio '{criterion}' para '{material}' debe estar entre 0 y 10.")

    # [CORRECCIÓN 2]
    def normalize_min_max(
        self, matrix: dict[str, list[float]], directions: dict[str, str] | None = None
    ) -> dict[str, list[float]]:
        directions = directions or CRITERIA_DIRECTION
        normalized: dict[str, list[float]] = {}
        for criterion, values in matrix.items():
            arr = np.asarray(values, dtype=float)
            minimum, maximum = float(np.min(arr)), float(np.max(arr))
            if np.isclose(maximum, minimum):
                normalized[criterion] = np.ones_like(arr, dtype=float).tolist()
            elif directions.get(criterion, "max") == "min":
                normalized[criterion] = ((maximum - arr) / (maximum - minimum)).tolist()
            else:
                normalized[criterion] = ((arr - minimum) / (maximum - minimum)).tolist()
        return normalized

    def normalize_vector(self, matrix: dict[str, list[float]]) -> dict[str, list[float]]:
        """Normalización vectorial de TOPSIS: r_ij = x_ij / sqrt(sum_i x_ij²)."""
        normalized: dict[str, list[float]] = {}
        for criterion, values in matrix.items():
            arr = np.asarray(values, dtype=float)
            norm = float(np.sqrt(np.sum(arr**2)))
            normalized[criterion] = (arr / norm if norm > 0 else np.zeros_like(arr)).tolist()
        return normalized

    # Nivel 2: método factorial de la ISO 15686-1 (sustituye al modelo de Tuutti).
    def reference_service_lives(self, material_names: list[str], matrix: dict[str, list[float]]) -> list[float]:
        if SERVICE_LIFE_KEY in matrix and matrix[SERVICE_LIFE_KEY] is not None:
            values = [float(v) for v in matrix[SERVICE_LIFE_KEY]]
            if len(values) != len(material_names):
                raise ValueError("La columna de vida útil no coincide con la cantidad de materiales.")
        elif self.service_lives:
            values = [float(self.service_lives.get(name, self.reference_life)) for name in material_names]
        else:
            values = [float(self.reference_life)] * len(material_names)
        if any((not np.isfinite(v)) or v <= 0 for v in values):
            raise ValueError("La vida útil de referencia debe ser un número positivo (años).")
        return values

    def calculate_life_cycle(self, material_names: list[str], matrix: dict[str, list[float]]) -> list[float]:
        rsl = np.asarray(self.reference_service_lives(material_names, matrix), dtype=float)
        factors = np.ones(len(material_names))
        if self.service_factors:
            for index, name in enumerate(material_names):
                f = self.service_factors.get(name, {})
                for key in FACTOR_KEYS:
                    value = float(f.get(key, 1.0))
                    if value <= 0:
                        raise ValueError(f"El factor {key} de '{name}' debe ser positivo.")
                    factors[index] *= value
        return (rsl * factors).tolist()

    # [CORRECCIÓN 1]
    def annualize_lca(self, matrix: dict[str, list[float]], life_years: list[float]) -> dict[str, list[float]]:
        annualized: dict[str, list[float]] = {}
        for criterion, annualized_name in ANNUALIZED_MAP.items():
            values = np.asarray(matrix[criterion], dtype=float)
            annualized[annualized_name] = (values / np.asarray(life_years, dtype=float)).tolist()
        return annualized

    # [CORRECCIÓN 8]
    def topsis(self, matrix: dict[str, list[float]], weights: dict[str, float]) -> list[float]:
        criteria = [criterion for criterion in MODEL_CRITERIA if criterion in matrix and criterion in weights]
        vector = self.normalize_vector({criterion: matrix[criterion] for criterion in criteria})
        normalized = np.asarray([vector[criterion] for criterion in criteria], dtype=float).T
        weighted = normalized * np.asarray([weights[criterion] for criterion in criteria])
        ideal_positive = np.array(
            [np.max(weighted[:, i]) if CRITERIA_DIRECTION[c] == "max" else np.min(weighted[:, i]) for i, c in enumerate(criteria)]
        )
        ideal_negative = np.array(
            [np.min(weighted[:, i]) if CRITERIA_DIRECTION[c] == "max" else np.max(weighted[:, i]) for i, c in enumerate(criteria)]
        )
        positive_distance = np.linalg.norm(weighted - ideal_positive, axis=1)
        negative_distance = np.linalg.norm(weighted - ideal_negative, axis=1)
        denominator = positive_distance + negative_distance
        return np.divide(
            negative_distance,
            denominator,
            out=np.full(len(weighted), 0.5, dtype=float),
            where=denominator > 0,
        ).tolist()

    # [CORRECCIÓN 8]
    def wlc(self, matrix: dict[str, list[float]], weights: dict[str, float]) -> list[float]:
        normalized = self.normalize_min_max(matrix, CRITERIA_DIRECTION)
        return [
            sum(weights[criterion] * normalized[criterion][index] for criterion in normalized if criterion in weights)
            for index in range(len(next(iter(normalized.values()))))
        ]

    # [REFACTOR], [CORRECCIÓN 1], [CORRECCIÓN 5], [CORRECCIÓN 6], [CORRECCIÓN 8]
    def _evaluate(
        self,
        material_names: list[str],
        matrix: dict[str, list[float]],
        climate: dict[str, float],
        weights: dict[str, float] | None,
        on_progress: ProgressCallback | None = None,
    ) -> dict[str, Any]:
        def report(step_index: int) -> None:
            if on_progress is not None:
                on_progress(*PROGRESS_STEPS[step_index])

        report(0)
        prepared_weights = self._prepare_weights(weights)
        self.validate_inputs(matrix, material_names)
        model_matrix = {criterion: list(matrix[criterion]) for criterion in MODEL_CRITERIA if criterion in matrix}
        missing = [criterion for criterion in prepared_weights if criterion not in model_matrix]
        if missing:
            raise ValueError(f"Falta el criterio con peso: {', '.join(missing)}.")
        report(1)
        # ``climate`` se conserva en la firma por compatibilidad con la API; el Nivel 2 ya no lo usa.
        life_years = self.calculate_life_cycle(material_names, matrix)
        report(2)
        annualized = self.annualize_lca(model_matrix, life_years)
        scoring_matrix = dict(model_matrix)
        if self.use_annualized:
            for criterion, annualized_name in ANNUALIZED_MAP.items():
                scoring_matrix[criterion] = annualized[annualized_name]
        if self.aggregation not in {"topsis", "wlc"}:
            raise ValueError("aggregation debe ser 'topsis' o 'wlc'.")
        # Se expone la normalización que realmente usa el método de agregación elegido.
        if self.aggregation == "topsis":
            normalized = self.normalize_vector(scoring_matrix)
        else:
            normalized = self.normalize_min_max(scoring_matrix, CRITERIA_DIRECTION)
        report(3)
        topsis_scores = self.topsis(scoring_matrix, prepared_weights)
        wlc_scores = self.wlc(scoring_matrix, prepared_weights)
        scores = topsis_scores if self.aggregation == "topsis" else wlc_scores
        rows: list[dict[str, Any]] = []
        for index, material in enumerate(material_names):
            rows.append(
                {
                    "material": material,
                    "score": float(scores[index]),
                    "topsis_ci": float(topsis_scores[index]),
                    "wlc_score": float(wlc_scores[index]),
                    "life_years": float(life_years[index]),
                    "annualized_co2": float(annualized["annualized_co2"][index]),
                    "annualized_energy": float(annualized["annualized_energy"][index]),
                    **{criterion: float(model_matrix[criterion][index]) for criterion in MODEL_CRITERIA},
                    "contribution": {
                        criterion: float(prepared_weights[criterion] * normalized[criterion][index])
                        for criterion in prepared_weights
                    },
                }
            )
        rows.sort(key=lambda item: item["score"], reverse=True)
        for rank, row in enumerate(rows, start=1):
            row["rank"] = rank
        return {
            "rows": rows,
            "weights": prepared_weights,
            "normalized": normalized,
            "annualized": annualized,
            "life_years": life_years,
            "scoring_matrix": scoring_matrix,
        }

    # [REFACTOR]
    def _normalize_level(self, scores: dict[str, float], direction: str) -> dict[str, float]:
        """Lleva los puntajes de un nivel a 0–1 con min-max direccional (1 = mejor)."""
        names = list(scores)
        values = self.normalize_min_max({"level": [scores[name] for name in names]}, {"level": direction})["level"]
        return {name: float(value) for name, value in zip(names, values)}

    def _tree_from_result(self, material_names: list[str], result: dict[str, Any]) -> DecisionNode:
        rows = result["rows"]
        normalized = result["normalized"]
        annualized = result["annualized"]
        weights = result["weights"]
        # Min-max direccional de los criterios, siempre en 0–1 con 1 = mejor,
        # independientemente de la normalización que use el método de agregación.
        directional = self.normalize_min_max(result["scoring_matrix"], CRITERIA_DIRECTION)
        tree = DecisionNode(
            name="Modelo de Evaluación Integral",
            description="Árbol de decisión integrado MCDM-LCA",
            score_by_material={row["material"]: row["score"] for row in rows},
        )
        level_1 = DecisionNode(
            name="Nivel 1: Validación y preparación de datos",
            description=(
                "Verificación de rangos y normalización vectorial (TOPSIS)."
                if self.aggregation == "topsis"
                else "Verificación de rangos y normalización min-max direccional (WLC)."
            ),
            criteria={criterion: float(np.mean(values)) for criterion, values in normalized.items()},
            score_by_material={
                material: float(np.mean([values[index] for values in normalized.values()]))
                for index, material in enumerate(material_names)
            },
            normalized_scores={
                material: float(np.mean([values[index] for values in directional.values()]))
                for index, material in enumerate(material_names)
            },
        )
        level_2 = DecisionNode(
            name="Nivel 2: Cálculo de durabilidad y vida útil",
            description="Método factorial ISO 15686-1: L_i = RSL_i · Π f_k,i; sin datos específicos se usa una vida útil de referencia común.",
            criteria={
                "reference_life": float(self.reference_life),
                "vida_util_especifica": float(bool(self.service_lives)),
                "factores_aplicados": float(bool(self.service_factors)),
            },
            score_by_material={row["material"]: row["life_years"] for row in rows},
            normalized_scores=self._normalize_level({row["material"]: row["life_years"] for row in rows}, "max"),
            unit="años",
        )
        level_3 = DecisionNode(
            name="Nivel 3: Integración LCA-MCDM",
            description="Impactos anualizados por CO2 y energía.",
            criteria={criterion: float(np.mean(values)) for criterion, values in annualized.items()},
            score_by_material={row["material"]: row["annualized_co2"] for row in rows},
            normalized_scores=self._normalize_level({row["material"]: row["annualized_co2"] for row in rows}, "min"),
            unit="kg CO₂-eq/(t·año)",
        )
        level_4 = DecisionNode(
            name="Nivel 4: Agregación ponderada y ranking",
            description=f"Agregación {self.aggregation}; pesos usados.",
            criteria=weights,
            score_by_material={row["material"]: row["score"] for row in rows},
            # TOPSIS (Cᵢ) y WLC ya entregan un puntaje en 0–1; no se re-escala.
            normalized_scores={row["material"]: row["score"] for row in rows},
        )
        for level in (level_1, level_2, level_3, level_4):
            tree.add_child(level)
        for row in rows:
            level_4.add_child(
                DecisionNode(
                    name=row["material"],
                    description=f"Puntuación final: {row['score']:.4f}",
                    criteria={
                        "score": row["score"],
                        "topsis_ci": row["topsis_ci"],
                        "wlc_score": row["wlc_score"],
                        "life_years": row["life_years"],
                    },
                    score_by_material={row["material"]: row["score"]},
                )
            )
        return tree

    def build_decision_tree(
        self,
        material_names: list[str],
        matrix: dict[str, list[float]],
        climate: dict[str, float],
        weights: dict[str, float] | None = None,
    ) -> DecisionNode:
        result = self._evaluate(material_names, matrix, climate, weights)
        result["climate"] = climate
        return self._tree_from_result(material_names, result)

    def print_decision_tree(self, node: DecisionNode, depth: int = 0) -> None:
        indent = "  " * depth
        print(f"{indent}- {node.name}")
        if node.criteria:
            for key, value in node.criteria.items():
                print(f"{indent}    • {key}: {value}")
        if node.score_by_material:
            print(f"{indent}    • Puntajes por material: {node.score_by_material}")
        for child in node.children:
            self.print_decision_tree(child, depth + 1)

    def render_decision_tree_text(self, node: DecisionNode, include_details: bool = True) -> str:
        lines: list[str] = []

        def visit(current: DecisionNode, prefix: str, is_last: bool, is_root: bool = False) -> None:
            connector = "" if is_root else ("└── " if is_last else "├── ")
            lines.append(f"{prefix}{connector}{current.name}")
            child_prefix = prefix if is_root else f"{prefix}{'    ' if is_last else '│   '}"
            if include_details and current.description:
                lines.append(f"{child_prefix}desc: {current.description}")
            if include_details and current.criteria:
                lines.append(f"{child_prefix}criterios:")
                for key, value in current.criteria.items():
                    lines.append(f"{child_prefix}  - {key}: {value:.6g}" if isinstance(value, float) else f"{child_prefix}  - {key}: {value}")
            if include_details and current.score_by_material:
                lines.append(f"{child_prefix}puntajes:")
                for material, score in current.score_by_material.items():
                    lines.append(f"{child_prefix}  - {material}: {score:.6g}")
            for index, child in enumerate(current.children):
                visit(child, child_prefix, index == len(current.children) - 1)

        visit(node, "", True, True)
        return "\n".join(lines)

    def _build_rich_tree(self, node: DecisionNode, include_details: bool = True) -> Any:
        from rich.tree import Tree

        branch = Tree(f"[bold cyan]{node.name}[/bold cyan]")
        if include_details and node.description:
            branch.add(f"[dim]{node.description}[/dim]")
        if include_details and node.criteria:
            criteria_branch = branch.add("[yellow]Criterios[/yellow]")
            for key, value in node.criteria.items():
                criteria_branch.add(f"{key}: {value:.6g}" if isinstance(value, float) else f"{key}: {value}")
        if include_details and node.score_by_material:
            scores_branch = branch.add("[green]Puntajes por material[/green]")
            for material, score in node.score_by_material.items():
                scores_branch.add(f"{material}: {score:.6g}")
        for child in node.children:
            branch.add(self._build_rich_tree(child, include_details))
        return branch

    def print_decision_tree_rich(self, node: DecisionNode, include_details: bool = True) -> None:
        from rich.console import Console

        Console(force_terminal=True, soft_wrap=True).print(self._build_rich_tree(node, include_details))

    def calculate_scores(
        self,
        material_names: list[str],
        matrix: dict[str, list[float]],
        climate: dict[str, float],
        weights: dict[str, float] | None = None,
        on_progress: ProgressCallback | None = None,
    ) -> tuple[list[dict[str, Any]], DecisionNode]:
        result = self._evaluate(material_names, matrix, climate, weights, on_progress)
        result["climate"] = climate
        return result["rows"], self._tree_from_result(material_names, result)

    # Análisis de umbrales de vida útil (Fase 5 del artículo).
    def life_thresholds(
        self,
        material_names: list[str],
        matrix: dict[str, list[float]],
        weights: dict[str, float] | None = None,
        max_factor: float = 5.0,
        step: float = 0.01,
    ) -> dict[str, dict[str, float | int | None]]:
        """Para cada material, vida útil (años) a la que gana o pierde una posición,
        con los demás materiales en su vida útil de referencia."""
        import copy

        base_lives = self.reference_service_lives(material_names, matrix)

        def ranks(lives: list[float]) -> dict[str, int]:
            m = copy.deepcopy(matrix)
            m[SERVICE_LIFE_KEY] = lives
            rows = self._evaluate(material_names, m, {}, weights)["rows"]
            return {row["material"]: row["rank"] for row in rows}

        base = ranks(base_lives)
        out: dict[str, dict[str, float | int | None]] = {}
        for i, name in enumerate(material_names):
            up = down = None
            f = 1.0 + step
            while f <= max_factor + 1e-9 and up is None:
                lives = list(base_lives)
                lives[i] = base_lives[i] * f
                if ranks(lives)[name] < base[name]:
                    up = round(lives[i], 2)
                f += step
            f = 1.0 - step
            while f > step and down is None:
                lives = list(base_lives)
                lives[i] = base_lives[i] * f
                if ranks(lives)[name] > base[name]:
                    down = round(lives[i], 2)
                f -= step
            out[name] = {"posicion": base[name], "sube_con_anios": up, "baja_con_anios": down}
        return out
