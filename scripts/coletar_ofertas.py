#!/usr/bin/env python3
"""
Coletor de ofertas para o site Vale a Pena? (Shopee + Amazon).

Como funciona:
1. Sempre lê data/manual_ofertas.json (links reais cadastrados manualmente).
2. Se os Secrets da Shopee estiverem configurados, consulta a API oficial de Afiliados da Shopee.
3. Se os Secrets da Amazon estiverem configurados, consulta a API de Produtos da Amazon Associados.
4. Se nenhuma API estiver configurada ainda (ex.: aguardando aprovação), mantém
   com segurança o data/ofertas.json atual sem quebrar o site nem o workflow.

IMPORTANTE:
- Nunca coloque chaves ou senhas diretamente neste arquivo (o repositório gratuito é público).
- Cadastre todas as credenciais em: Settings > Secrets and variables > Actions.
- Antes de ativar cada integração, confirme a URL/versão atual do endpoint na documentação
  oficial do portal Shopee Afiliados e do portal Amazon Associados.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import json
import os
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT_DIR / "scripts" / "config.json"
MANUAL_PATH = ROOT_DIR / "data" / "manual_ofertas.json"
OUTPUT_PATH = ROOT_DIR / "data" / "ofertas.json"

BR_TZ = dt.timezone(dt.timedelta(hours=-3))


def agora_iso() -> str:
    return dt.datetime.now(BR_TZ).isoformat(timespec="seconds")


def load_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    try:
        with path.open("r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError) as exc:
        print(f"[AVISO] Não foi possível ler {path}: {exc}")
        return default


def calcular_desconto(preco_de: float, preco_por: float, informado: int | None = None) -> int:
    if informado is not None and informado >= 0:
        return int(round(informado))
    if preco_de and preco_por and preco_de > preco_por > 0:
        return int(round((1.0 - (preco_por / preco_de)) * 100))
    return 0


def escolher_selo(desconto: int, selo_atual: str = "") -> str:
    if selo_atual:
        return selo_atual
    if desconto >= 40:
        return "SUPER OFERTA"
    if desconto >= 28:
        return "VALE MUITO"
    if desconto >= 15:
        return "VALE A PENA"
    return "BARATO"


def normalizar_id(loja: str, bruto: str, idx: int) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", bruto.lower()).strip("-")[:32]
    prefixo = loja.lower()[:3]
    return f"{prefixo}-{slug or idx}-{idx}"


def normalizar_oferta_manual(item: dict[str, Any], idx: int) -> dict[str, Any] | None:
    titulo = str(item.get("titulo", "")).strip()
    link = str(item.get("link", "")).strip()
    if not titulo or not link or not link.startswith(("https://", "http://")):
        return None
    loja = str(item.get("loja", "Shopee")).strip() or "Shopee"
    preco_por = float(item.get("preco_por") or 0)
    preco_de = float(item.get("preco_de") or preco_por)
    desconto = calcular_desconto(preco_de, preco_por, item.get("desconto"))
    return {
        "id": str(item.get("id") or normalizar_id(loja, titulo, idx)),
        "titulo": titulo,
        "loja": loja,
        "categoria": str(item.get("categoria", "Eletrônicos")).strip() or "Eletrônicos",
        "preco_de": round(preco_de, 2),
        "preco_por": round(preco_por, 2),
        "desconto": desconto,
        "pagamento": str(item.get("pagamento", "Confira condições na loja")).strip(),
        "selo": escolher_selo(desconto, str(item.get("selo", "")).strip()),
        "nota_verificacao": str(item.get("nota_verificacao", "Curadoria Vale a Pena?")).strip(),
        "cupom": str(item.get("cupom", "")).strip(),
        "imagem": str(item.get("imagem", "")).strip(),
        "icone": str(item.get("icone", "tag")).strip(),
        "link": link,
        "atualizado_em": str(item.get("atualizado_em") or agora_iso()),
        "quente": bool(item.get("quente", desconto >= 25)),
        "demo": False,
        "origem": "manual",
    }


def coletar_manuais() -> list[dict[str, Any]]:
    bruto = load_json(MANUAL_PATH, {"ofertas": []})
    lista = bruto.get("ofertas", []) if isinstance(bruto, dict) else []
    resultado = []
    for idx, item in enumerate(lista, start=1):
        if isinstance(item, dict):
            norm = normalizar_oferta_manual(item, idx)
            if norm:
                resultado.append(norm)
    print(f"[MANUAL] {len(resultado)} oferta(s) manual(is) carregada(s).")
    return resultado


# ---------------------------------------------------------------------------
# Integração Shopee Afiliados (API GraphQL)
# Secrets necessários: SHOPEE_APP_ID, SHOPEE_APP_SECRET, SHOPEE_API_URL
# Confirme a URL exata e o formato do schema no portal Shopee Afiliados > API.
# ---------------------------------------------------------------------------
def coletar_shopee(config: dict[str, Any]) -> list[dict[str, Any]]:
    app_id = os.getenv("SHOPEE_APP_ID", "").strip()
    app_secret = os.getenv("SHOPEE_APP_SECRET", "").strip()
    api_url = os.getenv("SHOPEE_API_URL", "").strip()

    if not app_id or not app_secret or not api_url:
        print(
            "[SHOPEE] Secrets ausentes (SHOPEE_APP_ID, SHOPEE_APP_SECRET e/ou SHOPEE_API_URL). "
            "Integração pulada com segurança."
        )
        return []

    limite = int(config.get("limite_por_palavra", 6))
    categorias = config.get("categorias_monitoradas", [])
    ofertas: list[dict[str, Any]] = []

    for entrada in categorias:
        if "Shopee" not in entrada.get("lojas", []):
            continue
        termo = str(entrada.get("termo", "")).strip()
        categoria = str(entrada.get("categoria", "Eletrônicos")).strip()
        if not termo:
            continue

        # Ajuste os campos GraphQL conforme a documentação oficial exibida no seu painel Shopee Afiliados.
        termo_escapado = termo.replace('"', '\\"')
        query = (
            f'{{ productOfferV2(keyword: "{termo_escapado}", listType: 0, sortType: 2, limit: {limite}) '
            '{ nodes { itemId productName imageUrl offerLink priceMin priceMax priceDiscountRate commissionRate sales } } }'
        )
        payload = json.dumps({"query": query}, separators=(",", ":"))
        timestamp = str(int(time.time()))
        assinatura_base = f"{app_id}{timestamp}{payload}{app_secret}"
        assinatura = hashlib.sha256(assinatura_base.encode("utf-8")).hexdigest()

        headers = {
            "Content-Type": "application/json",
            "Authorization": f"SHA256 Credential={app_id}, Timestamp={timestamp}, Signature={assinatura}",
        }

        try:
            resp = requests.post(api_url, data=payload, headers=headers, timeout=20)
            resp.raise_for_status()
            dados = resp.json()
            nodes = (
                dados.get("data", {})
                .get("productOfferV2", {})
                .get("nodes", [])
            )
            for idx, node in enumerate(nodes, start=1):
                titulo = str(node.get("productName", "")).strip()
                link = str(node.get("offerLink", "")).strip()
                preco_por = float(node.get("priceMin") or 0)
                preco_max = float(node.get("priceMax") or preco_por)
                desconto_raw = node.get("priceDiscountRate")
                desconto = int(round(float(desconto_raw))) if desconto_raw is not None else 0
                if desconto > 0 and preco_max <= preco_por and desconto < 95:
                    preco_de = preco_por / (1.0 - desconto / 100.0)
                else:
                    preco_de = max(preco_max, preco_por)
                    desconto = calcular_desconto(preco_de, preco_por, desconto or None)
                if not titulo or not link or preco_por <= 0:
                    continue
                if desconto < int(config.get("desconto_minimo_percentual", 0)):
                    continue
                ofertas.append(
                    {
                        "id": f"shp-{node.get('itemId', idx)}",
                        "titulo": titulo,
                        "loja": "Shopee",
                        "categoria": categoria,
                        "preco_de": round(preco_de, 2),
                        "preco_por": round(preco_por, 2),
                        "desconto": desconto,
                        "pagamento": "Confira cupons de frete grátis no app",
                        "selo": escolher_selo(desconto),
                        "nota_verificacao": "Coleta automática Shopee Afiliados",
                        "cupom": "",
                        "imagem": str(node.get("imageUrl", "")).strip(),
                        "icone": "tag",
                        "link": link,
                        "atualizado_em": agora_iso(),
                        "quente": desconto >= 25,
                        "demo": False,
                        "origem": "shopee-api",
                    }
                )
        except Exception as exc:
            print(f"[SHOPEE] Erro ao buscar '{termo}': {exc}")

    print(f"[SHOPEE] {len(ofertas)} oferta(s) coletada(s).")
    return ofertas


# ---------------------------------------------------------------------------
# Integração Amazon Associados (adaptador com assinatura AWS SigV4)
# Secrets necessários: AMAZON_ACCESS_KEY, AMAZON_SECRET_KEY,
# AMAZON_PARTNER_TAG, AMAZON_API_HOST, AMAZON_API_REGION (e opcional AMAZON_API_PATH).
# Confirme a versão vigente da API (PA-API / Creators API), host, path e campos
# na central oficial Amazon Associados após a aprovação da conta.
# ---------------------------------------------------------------------------
def _sign(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sigv4_headers(
    host: str,
    region: str,
    service: str,
    target: str,
    path: str,
    payload: str,
    access_key: str,
    secret_key: str,
) -> dict[str, str]:
    now = dt.datetime.now(dt.timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    content_type = "application/json; charset=utf-8"

    canonical_headers = (
        f"content-encoding:amz-1.0\n"
        f"content-type:{content_type}\n"
        f"host:{host}\n"
        f"x-amz-date:{amz_date}\n"
        f"x-amz-target:{target}\n"
    )
    signed_headers = "content-encoding;content-type;host;x-amz-date;x-amz-target"
    payload_hash = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    canonical_request = (
        f"POST\n{path}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    )

    credential_scope = f"{date_stamp}/{region}/{service}/aws4_request"
    string_to_sign = (
        f"AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n"
        f"{hashlib.sha256(canonical_request.encode('utf-8')).hexdigest()}"
    )

    k_date = _sign(("AWS4" + secret_key).encode("utf-8"), date_stamp)
    k_region = _sign(k_date, region)
    k_service = _sign(k_region, service)
    k_signing = _sign(k_service, "aws4_request")
    signature = hmac.new(
        k_signing, string_to_sign.encode("utf-8"), hashlib.sha256
    ).hexdigest()

    authorization = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{credential_scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    return {
        "Content-Encoding": "amz-1.0",
        "Content-Type": content_type,
        "Host": host,
        "X-Amz-Date": amz_date,
        "X-Amz-Target": target,
        "Authorization": authorization,
    }


def coletar_amazon(config: dict[str, Any]) -> list[dict[str, Any]]:
    access_key = os.getenv("AMAZON_ACCESS_KEY", "").strip()
    secret_key = os.getenv("AMAZON_SECRET_KEY", "").strip()
    partner_tag = os.getenv("AMAZON_PARTNER_TAG", "").strip()
    api_host = os.getenv("AMAZON_API_HOST", "").strip()
    api_region = os.getenv("AMAZON_API_REGION", "us-east-1").strip()
    api_path = os.getenv("AMAZON_API_PATH", "/paapi5/searchitems").strip()
    api_service = os.getenv("AMAZON_API_SERVICE", "ProductAdvertisingAPI").strip()
    api_target = os.getenv(
        "AMAZON_API_TARGET",
        "com.amazon.paapi5.v1.ProductAdvertisingAPIv1.SearchItems",
    ).strip()

    if not all([access_key, secret_key, partner_tag, api_host]):
        print(
            "[AMAZON] Secrets ausentes (AMAZON_ACCESS_KEY, AMAZON_SECRET_KEY, "
            "AMAZON_PARTNER_TAG e/ou AMAZON_API_HOST). Integração pulada com segurança."
        )
        return []

    limite = min(int(config.get("limite_por_palavra", 6)), 10)
    categorias = config.get("categorias_monitoradas", [])
    ofertas: list[dict[str, Any]] = []

    for entrada in categorias:
        if "Amazon" not in entrada.get("lojas", []):
            continue
        termo = str(entrada.get("termo", "")).strip()
        categoria = str(entrada.get("categoria", "Eletrônicos")).strip()
        if not termo:
            continue

        body = {
            "Keywords": termo,
            "SearchIndex": "All",
            "ItemCount": limite,
            "PartnerTag": partner_tag,
            "PartnerType": "Associates",
            "Marketplace": f"www.{api_host.replace('webservices.', '')}",
            "Resources": [
                "Images.Primary.Large",
                "ItemInfo.Title",
                "Offers.Listings.Price",
                "Offers.Listings.SavingBasis",
            ],
        }
        payload = json.dumps(body, separators=(",", ":"))
        headers = _sigv4_headers(
            host=api_host,
            region=api_region,
            service=api_service,
            target=api_target,
            path=api_path,
            payload=payload,
            access_key=access_key,
            secret_key=secret_key,
        )
        url = f"https://{api_host}{api_path}"

        try:
            resp = requests.post(url, data=payload, headers=headers, timeout=20)
            resp.raise_for_status()
            dados = resp.json()
            itens = dados.get("SearchResult", {}).get("Items", [])
            for idx, item in enumerate(itens, start=1):
                titulo = (
                    item.get("ItemInfo", {}).get("Title", {}).get("DisplayValue", "").strip()
                )
                link = str(item.get("DetailPageURL", "")).strip()
                imagem = (
                    item.get("Images", {})
                    .get("Primary", {})
                    .get("Large", {})
                    .get("URL", "")
                    .strip()
                )
                listings = item.get("Offers", {}).get("Listings", [])
                if not listings or not titulo or not link:
                    continue
                price_info = listings[0].get("Price", {})
                saving_info = listings[0].get("SavingBasis", {})
                preco_por = float(price_info.get("Amount") or 0)
                preco_de = float(saving_info.get("Amount") or preco_por)
                desconto = calcular_desconto(
                    preco_de,
                    preco_por,
                    price_info.get("Savings", {}).get("Percentage"),
                )
                if preco_por <= 0:
                    continue
                if desconto < int(config.get("desconto_minimo_percentual", 0)):
                    continue
                ofertas.append(
                    {
                        "id": f"amz-{item.get('ASIN', idx)}",
                        "titulo": titulo,
                        "loja": "Amazon",
                        "categoria": categoria,
                        "preco_de": round(preco_de, 2),
                        "preco_por": round(preco_por, 2),
                        "desconto": desconto,
                        "pagamento": "Confira parcelamento e Prime na Amazon",
                        "selo": escolher_selo(desconto),
                        "nota_verificacao": "Coleta automática Amazon Associados",
                        "cupom": "",
                        "imagem": imagem,
                        "icone": "tag",
                        "link": link,
                        "atualizado_em": agora_iso(),
                        "quente": desconto >= 25,
                        "demo": False,
                        "origem": "amazon-api",
                    }
                )
        except Exception as exc:
            print(f"[AMAZON] Erro ao buscar '{termo}': {exc}")

    print(f"[AMAZON] {len(ofertas)} oferta(s) coletada(s).")
    return ofertas


def deduplicar(ofertas: list[dict[str, Any]]) -> list[dict[str, Any]]:
    vistos: set[str] = set()
    saida: list[dict[str, Any]] = []
    for item in ofertas:
        parsed = urlparse(item.get("link", ""))
        chave = f"{item.get('loja', '').lower()}|{parsed.netloc}{parsed.path}|{item.get('titulo', '').lower()[:60]}"
        if chave in vistos:
            continue
        vistos.add(chave)
        saida.append(item)
    return saida


def main() -> None:
    config = load_json(CONFIG_PATH, {})
    atual = load_json(OUTPUT_PATH, {"meta": {}, "cupons": [], "ofertas": []})

    manuais = coletar_manuais()
    shopee = coletar_shopee(config)
    amazon = coletar_amazon(config)
    reais = deduplicar(manuais + shopee + amazon)

    if not reais:
        print(
            "[INFO] Nenhuma oferta real coletada (APIs ainda não configuradas e "
            "data/manual_ofertas.json está vazio). Mantendo data/ofertas.json atual intacto."
        )
        return

    reais.sort(key=lambda x: (1 if x.get("origem") == "manual" else 0, x.get("desconto", 0)), reverse=True)
    limite_total = int(config.get("limite_total_ofertas", 60))
    reais = reais[:limite_total]

    lojas_ativas = sorted({o["loja"] for o in reais})
    novo_arquivo = {
        "meta": {
            "atualizado_em": agora_iso(),
            "modo": "producao",
            "lojas_ativas": lojas_ativas,
            "total_ofertas": len(reais),
            "mensagem": "Ofertas atualizadas automaticamente pelo coletor Vale a Pena?.",
        },
        "cupons": atual.get("cupons", []),
        "ofertas": reais,
    }

    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with OUTPUT_PATH.open("w", encoding="utf-8") as f:
        json.dump(novo_arquivo, f, ensure_ascii=False, indent=2)

    print(f"[OK] data/ofertas.json atualizado com {len(reais)} oferta(s) reais ({', '.join(lojas_ativas)}).")


if __name__ == "__main__":
    main()
