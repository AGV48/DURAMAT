from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.services.decision_model import SERVICE_LIFE_KEY, DecisionModelEngine

# Excel de referencia: se busca la última versión y, si no existe, la anterior.
_ROOT = Path(__file__).parents[2]
WORKBOOK_PATH = next(
    (path for path in (_ROOT / "MCDM_Materiales.xlsx", _ROOT / "MCDM_Materiales_vf.xlsx", _ROOT / "DuramatFront" / "MCDM_Materiales.xlsx") if path.exists()),
    _ROOT / "MCDM_Materiales.xlsx",
)


MATERIALS = ["Concreto RCD", "Geopolímeros", "Bambú", "Biochar", "Vidrio reciclado", "Hempcrete", "Ceniza cáscara arroz", "Fibras plástico"]
MATRIX = {
    "co2": [320, 100, 50, 180, 280, 40, 210, 240],
    "energy": [1.2, 3.5, 0.5, 1.8, 1.0, 0.8, 0.6, 2.5],
    "technical_performance": [7.5, 8, 7, 7, 6.5, 5.5, 7, 6],
    "lcc_cost": [4, 6, 5.5, 5.5, 3.5, 7.5, 3, 3.5],
    "health_ecosystems": [3.5, 3, 1.5, 2, 2.5, 1.5, 2.5, 4.5],
}
CLIMATE = {"temperature_c": 24.0, "relative_humidity": 75.0, "co2_ppm": 420.0}
# Ci de la hoja «14_Mat_TOPSIS» del Excel (pesos de la hoja «5. Peso Final Combinado»).
EXCEL_CI = {
    "Concreto RCD": 0.4282,
    "Geopolímeros": 0.4634,
    "Bambú": 0.8414,
    "Biochar": 0.5592,
    "Vidrio reciclado": 0.5119,
    "Hempcrete": 0.7297,
    "Ceniza cáscara arroz": 0.6378,
    "Fibras plástico": 0.3475,
}


def test_static_topsis_matches_excel():
    ranking, _ = DecisionModelEngine(use_annualized=False).calculate_scores(MATERIALS, MATRIX, CLIMATE)
    assert {row["material"]: row["topsis_ci"] for row in ranking} == pytest.approx(EXCEL_CI, abs=0.0002)
    assert [row["material"] for row in ranking] == [
        "Bambú", "Hempcrete", "Ceniza cáscara arroz", "Biochar",
        "Vidrio reciclado", "Geopolímeros", "Concreto RCD", "Fibras plástico",
    ]


def test_annualized_ranking_has_bamboo_first_and_fibras_last():
    ranking, _ = DecisionModelEngine().calculate_scores(MATERIALS, MATRIX, CLIMATE)
    assert ranking[0]["material"] == "Bambú"
    assert ranking[-1]["material"] == "Fibras plástico"


def test_life_cycle_uses_common_reference_life_without_specific_data():
    engine = DecisionModelEngine()
    ranking, _ = engine.calculate_scores(MATERIALS, MATRIX, CLIMATE)
    assert all(row["life_years"] == engine.reference_life for row in ranking)
    assert all(row["annualized_co2"] == pytest.approx(row["co2"] / engine.reference_life) for row in ranking)


def test_life_cycle_iso_15686_factorial_method():
    # L_i = RSL_i · Π f_k,i; la columna de la matriz tiene prioridad sobre ``service_lives``.
    matrix = {**MATRIX, SERVICE_LIFE_KEY: [60, 80, 40, 50, 50, 30, 50, 50]}
    engine = DecisionModelEngine(service_lives={"Bambú": 999}, service_factors={"Bambú": {"A": 1.2, "E": 0.8}})
    ranking, _ = engine.calculate_scores(MATERIALS, matrix, CLIMATE)
    life = {row["material"]: row["life_years"] for row in ranking}
    assert life["Bambú"] == pytest.approx(40 * 1.2 * 0.8)
    assert life["Geopolímeros"] == pytest.approx(80)
    with pytest.raises(ValueError):
        DecisionModelEngine(service_factors={"Bambú": {"C": 0}}).calculate_scores(MATERIALS, MATRIX, CLIMATE)


def test_validation_and_aggregation_errors():
    with pytest.raises(ValueError):
        DecisionModelEngine().calculate_scores(MATERIALS, {**MATRIX, "co2": MATRIX["co2"][:-1]}, CLIMATE)
    with pytest.raises(ValueError):
        DecisionModelEngine().calculate_scores(MATERIALS, {**MATRIX, "co2": [-1] + MATRIX["co2"][1:]}, CLIMATE)
    with pytest.raises(ValueError):
        DecisionModelEngine().calculate_scores(MATERIALS, {**MATRIX, "technical_performance": [12] + MATRIX["technical_performance"][1:]}, CLIMATE)
    with pytest.raises(ValueError):
        DecisionModelEngine().calculate_scores(MATERIALS, MATRIX, CLIMATE, {"co2": 0.8})
    with pytest.raises(ValueError):
        DecisionModelEngine(aggregation="xyz").calculate_scores(MATERIALS, MATRIX, CLIMATE)


def test_weights_wlc_and_tree_shape():
    engine = DecisionModelEngine(aggregation="wlc")
    ranking, tree = engine.calculate_scores(MATERIALS, MATRIX, CLIMATE, {key: value * 1.0001 for key, value in {
        "co2": 0.3402, "energy": 0.2046, "technical_performance": 0.1865,
        "lcc_cost": 0.1598, "health_ecosystems": 0.1088,
    }.items()})
    assert all(0 <= row["wlc_score"] <= 1 for row in ranking)
    assert len([node for node in tree.children if node.name.startswith("Nivel")]) == 4
    assert len(tree.children[3].children) == 8


def test_api_evaluates_reference_workbook():
    workbook_path = WORKBOOK_PATH
    if not workbook_path.exists():
        pytest.skip("No existe el Excel de referencia.")
    from main import app

    with TestClient(app) as client:
        with workbook_path.open("rb") as workbook:
            response = client.post(
                "/api/evaluate",
                files={"file": ("MCDM_Materiales.xlsx", workbook, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
    assert response.status_code == 200
    payload = response.json()
    assert len(payload["ranking"]) == 8
    assert all("cantidad_menciones" not in row["contribution"] for row in payload["ranking"])
    assert sum(payload["weights"].values()) == pytest.approx(1)
    assert payload["ranking"][0]["material"].startswith("Bambú")


def test_api_stream_reports_progress_steps():
    workbook_path = WORKBOOK_PATH
    if not workbook_path.exists():
        pytest.skip("No existe el Excel de referencia.")
    import json

    from main import app

    with TestClient(app) as client:
        with workbook_path.open("rb") as workbook:
            response = client.post(
                "/api/evaluate/stream",
                files={"file": ("MCDM_Materiales.xlsx", workbook, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
    assert response.status_code == 200
    events = [json.loads(line) for line in response.text.splitlines() if line.strip()]
    assert [event["step"] for event in events if event["type"] == "progress"] == [1, 2, 3, 4]
    assert events[-1]["type"] == "result"
    assert len(events[-1]["data"]["ranking"]) == 8
