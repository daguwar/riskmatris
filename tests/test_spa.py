"""Tests for SPA serving and static-asset cache busting (riskmatris.routes.spa)."""

import re

from app import get_static_version

# ---------------------------------------------------------------------------
# Static asset cache busting
# ---------------------------------------------------------------------------


class TestStaticCacheBusting:
    """index.html must always be served fresh, while JS/CSS are referenced
    with a content-based version so a stale cached script can never run
    against newer markup (regression: an old cached app.js crashed with
    'effectiveThresholdInfo is null' after a deploy)."""

    def test_index_html_references_versioned_assets(self, test_client):
        version = get_static_version()
        for path in ("/", "/s/ABC123"):
            resp = test_client.get(path)
            assert resp.status_code == 200
            assert f"/static/app.js?v={version}" in resp.text
            # Every stylesheet under static/css/ must be versioned
            css_links = re.findall(r'href="(/static/[^"]+\.css[^"]*)"', resp.text)
            assert len(css_links) >= 10
            for link in css_links:
                assert link.endswith(f"?v={version}")
            assert "/static/styles.css" not in resp.text
            # The asset content hash is injected into a meta tag so the client
            # can cache-bust the i18n JSON fetches (they are cached for a day)
            assert f'<meta name="static-version" content="{version}"' in resp.text
            assert "__STATIC_VERSION__" not in resp.text
            # The SPA shell itself must always be revalidated
            assert resp.headers["cache-control"] == "no-cache"

    def test_version_is_stable_and_short(self):
        assert get_static_version() == get_static_version()
        assert len(get_static_version()) == 12

    def test_ttl_hours_injected_into_info_text(self, monkeypatch, test_client):
        import app as app_module

        monkeypatch.setattr(app_module, "SESSION_TTL_HOURS", 6)
        resp = test_client.get("/about")
        assert resp.status_code == 200
        assert "<strong>6</strong>" in resp.text
        # The placeholder must never leak to users
        assert "__TTL_HOURS__" not in resp.text
        # The landing page no longer carries the info text
        assert "__TTL_HOURS__" not in test_client.get("/").text


class TestAboutPage:
    """The /about page hosts the service info that used to clutter the landing
    page; it is served like the SPA shell (fresh, versioned assets)."""

    def test_about_page_served_with_versioned_assets(self, test_client):
        version = get_static_version()
        resp = test_client.get("/about")
        assert resp.status_code == 200
        assert f"/static/js/page.js?v={version}" in resp.text
        assert f'<meta name="static-version" content="{version}"' in resp.text
        assert "__STATIC_VERSION__" not in resp.text
        css_links = re.findall(r'href="(/static/[^"]+\.css[^"]*)"', resp.text)
        assert len(css_links) >= 10
        for link in css_links:
            assert link.endswith(f"?v={version}")
        assert resp.headers["cache-control"] == "no-cache"

    def test_landing_links_to_about(self, test_client):
        resp = test_client.get("/")
        assert resp.status_code == 200
        assert 'href="/about"' in resp.text

    def test_about_page_shows_version_and_support_mail(self, test_client):
        from riskmatris.config import APP_VERSION

        resp = test_client.get("/about")
        assert resp.status_code == 200
        # The version placeholder is replaced server-side with the running version
        assert "__APP_VERSION__" not in resp.text
        assert APP_VERSION in resp.text
        # The feedback line links to the support mailbox
        assert 'href="mailto:support@riskmatris.se"' in resp.text

    def test_about_version_links_to_release_notes(self, test_client):
        from riskmatris.config import APP_VERSION

        resp = test_client.get("/about")
        assert resp.status_code == 200
        # The version links to the matching GitHub release tag ("v" + APP_VERSION,
        # the tagging convention in AGENTS.md)
        assert f'href="https://github.com/daguwar/riskmatris/releases/tag/v{APP_VERSION}"' in resp.text


class TestConsequenceFirstOrder:
    """Issue #46: the Consequence voting box comes before Probability in both
    voting cards, and the summary table lists Consequence before Probability."""

    def test_voting_cards_render_consequence_before_probability(self, test_client):
        resp = test_client.get("/")
        assert resp.status_code == 200
        html = resp.text
        assert html.index('id="consOptionsGroup"') < html.index('id="probOptionsGroup"')
        assert html.index('id="adminConsOptionsGroup"') < html.index('id="adminProbOptionsGroup"')

    def test_summary_table_header_lists_consequence_before_probability(self, test_client):
        resp = test_client.get("/")
        assert resp.status_code == 200
        html = resp.text
        assert html.index('data-i18n="table.colCons"') < html.index('data-i18n="table.colProb"')

    def test_stat_chip_labels_are_localized(self, test_client):
        """The stat chips (avg consequence/probability, placement) must use
        i18n keys, not hardcoded Swedish."""
        resp = test_client.get("/")
        assert resp.status_code == 200
        html = resp.text
        for key in ("stat.avgCons", "stat.avgProb", "stat.placement"):
            assert f'data-i18n="{key}"' in html
        # The admin voting panel reuses the participant axis keys
        assert html.count('data-i18n="vote.consAxis"') == 2
        assert html.count('data-i18n="vote.probAxis"') == 2


class TestExportCard:
    """Issue #48: PNG/CSV export buttons live in their own card (not in the
    summary-table header) and their labels no longer name specific apps."""

    def test_export_buttons_in_dedicated_card(self, test_client):
        resp = test_client.get("/")
        assert resp.status_code == 200
        html = resp.text
        card = html.index('id="exportCard"')
        assert card < html.index('id="btnExportPng"') < html.index('id="btnExportCsv"')
        # Not inside the summary-table header anymore
        head = html.index("summary-table-head")
        table = html.index("table-responsive")
        assert 'id="btnExportPng"' not in html[head:table]
        assert 'id="btnExportCsv"' not in html[head:table]

    def test_export_button_labels_have_no_app_names(self):
        import json
        from pathlib import Path

        root = Path(__file__).resolve().parent.parent
        for lang in ("sv", "en"):
            data = json.loads((root / "static" / "i18n" / f"{lang}.json").read_text(encoding="utf-8"))
            for key in ("export.png", "export.csv"):
                value = data[key].lower()
                assert "powerpoint" not in value and "excel" not in value, f"{lang}:{key}"
