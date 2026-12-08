""" Deployment boundary regressions: parse only isolated verification configuration; never start or modify services."""
import copy
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


verification = load('production_verification', 'verify-production.py')
mcp = load('mcp_deployment', 'verify-mcp.py')


class MCPDeploymentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        """Requires the Docker CLI and its Compose v2 plugin for config interpolation."""
        if shutil.which('docker') is None:
            raise unittest.SkipTest('Docker CLI with the Compose v2 plugin is required for deployment config tests')
        try:
            probe = subprocess.run(['docker', 'compose', 'version'], cwd=ROOT.parent,
                                   capture_output=True, check=False)
        except OSError:
            probe = None
        if probe is None or probe.returncode != 0:
            raise unittest.SkipTest('Docker CLI with the Compose v2 plugin is required for deployment config tests')
        cls.config = json.loads(verification.compose('config', '--format', 'json').stdout)

    def test_production_network_credentials_and_user(self):
        mcp.validate_config(self.config)

    def test_forbidden_secret_recipient_fails(self):
        for name in ['worker', 'web', 'caddy', 'seed', 'migrate', 'backup']:
            changed = copy.deepcopy(self.config)
            changed['services'][name].setdefault('environment', {})['AGENT_GATEWAY_SECRET'] = 'forbidden'
            with self.subTest(service=name), self.assertRaises(AssertionError):
                mcp.validate_config(changed)

    def test_public_port_or_root_or_infrastructure_credentials_fail(self):
        for field, value in [('ports', [{'target': 8790, 'published': '8790'}]), ('user', '0'),
                             ('networks', {'default': {}, 'proxy': {}, 'agent': {}})]:
            changed = copy.deepcopy(self.config)
            changed['services']['mcp'][field] = value
            with self.subTest(field=field), self.assertRaises(AssertionError):
                mcp.validate_config(changed)
        changed = copy.deepcopy(self.config)
        changed['services']['mcp']['environment']['DATABASE_URL'] = 'forbidden'
        with self.assertRaises(AssertionError):
            mcp.validate_config(changed)

    def test_public_mcp_isolated_and_anonymous(self):
        service = self.config['services']['public-mcp']
        env = service['environment']
        self.assertEqual(service['entrypoint'], ['opennavo-public-mcp'])
        self.assertEqual(set(service['networks']), {'proxy'})
        self.assertEqual(env['OPENNAVO_PUBLIC_API_BASE'], 'http://api-proxy:8080/api/v1')
        self.assertEqual(env['OPENNAVO_PUBLIC_MCP_RATE_LIMIT'], '60')
        self.assertEqual(env['OPENNAVO_PUBLIC_MCP_RATE_WINDOW_SECONDS'], '60')
        self.assertEqual(service['networks']['proxy']['ipv4_address'], verification.ENV['PUBLIC_MCP_PROXY_IP'])
        self.assertIn(service['networks']['proxy']['ipv4_address'] + '/32', self.config['services']['api']['environment']['TRUSTED_PROXIES'].split(','))
        self.assertFalse(set(env) & {'AGENT_GATEWAY_SECRET', 'OPENNAVO_AGENT_API_BASE', 'OPENNAVO_TOKEN', 'OPENNAVO_OAUTH_ISSUER'})
        self.assertNotIn('ports', service)
        self.assertEqual(service['user'], '10001:10001')
        self.assertTrue(service['read_only'] and 'ALL' in service['cap_drop'])

    def test_resource_limits_connection_caps_and_lightweight_healthchecks(self):
        services = self.config['services']
        self.assertEqual(services['api']['deploy']['replicas'], 2)
        self.assertEqual(services['web']['deploy']['replicas'], 2)
        self.assertEqual(services['api']['environment']['DB_MAX_OPEN_CONNS'], '20')
        self.assertEqual(services['worker']['environment']['DB_MAX_OPEN_CONNS'], '20')
        self.assertEqual(services['api']['environment']['GOMEMLIMIT'], '600MiB')
        self.assertEqual(services['worker']['environment']['GOMEMLIMIT'], '750MiB')
        self.assertEqual(int(services['api']['deploy']['resources']['limits']['memory']), 768 * 1024 * 1024)
        self.assertEqual(int(services['worker']['deploy']['resources']['limits']['memory']), 896 * 1024 * 1024)
        self.assertEqual(int(services['mcp']['deploy']['resources']['limits']['memory']), 320 * 1024 * 1024)
        self.assertEqual(int(services['public-mcp']['deploy']['resources']['limits']['memory']), 160 * 1024 * 1024)
        expected_probe = ['CMD', 'wget', '-q', '-T', '2', '-O', '/dev/null', 'http://127.0.0.1:8790/healthz']
        self.assertEqual(services['mcp']['healthcheck']['test'], expected_probe)
        self.assertEqual(services['public-mcp']['healthcheck']['test'], expected_probe)

    def test_rolling_prepare_upgrades_existing_overlay_limits_and_mcp_healthchecks(self):
        deploy_tests = load('test_github_deploy', 'test_github_deploy.py')
        import tempfile
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            (directory / '.env').write_text('PUBLIC_MCP_PROXY_IP=172.30.80.3\nPUBLIC_MCP_PROXY_IP_ALT=172.30.80.4\n')
            for name in ['deploy', 'releases', 'assets']:
                (directory / name).mkdir()
            (directory / 'admin.caddy').write_text(':8081 {}')
            services = {kind: kind + '_previous' for kind in ['api', 'web', 'mcp', 'public-mcp', 'admin']}
            (directory / 'deploy/github-state.json').write_text(json.dumps({'services': services}))
            overlay = {
                'services': {
                    services['api']: {
                        'environment': {'GOMEMLIMIT': '900MiB', 'DB_MAX_OPEN_CONNS': '30'},
                        'networks': {'proxy': {'aliases': ['api-proxy']}},
                        'deploy': {'resources': {'limits': {'memory': '1024M'}}},
                    },
                    services['web']: {
                        'environment': {},
                        'networks': {},
                        'volumes': [{'source': str(directory / 'assets'), 'target': '/app/.output/public/_nuxt'}],
                    },
                    services['mcp']: {
                        'environment': {},
                        'networks': {},
                        'deploy': {'resources': {'limits': {'memory': '512M'}}},
                        'healthcheck': {'test': ['CMD', 'python', '-I', '-c', 'pass']},
                    },
                    services['public-mcp']: {
                        'entrypoint': ['opennavo-public-mcp'],
                        'environment': {'OPENNAVO_PUBLIC_API_BASE': 'http://api-proxy:8080/api/v1'},
                        'networks': {'proxy': {'aliases': ['public-mcp-proxy']}},
                        'deploy': {'resources': {'limits': {'memory': '256M'}}},
                        'healthcheck': {'test': ['CMD', 'python', '-I', '-c', 'pass']},
                    },
                    services['admin']: {
                        'environment': {},
                        'networks': {},
                        'volumes': [
                            {'source': str(directory / 'admin.caddy'), 'target': '/etc/caddy/Caddyfile'},
                            {'source': str(directory / 'admin'), 'target': '/srv/admin'},
                        ],
                    },
                    'worker': {
                        'environment': {'GOMEMLIMIT': '1000MiB', 'DB_MAX_OPEN_CONNS': '30'},
                        'deploy': {'resources': {'limits': {'memory': '1280M'}}},
                    },
                }
            }
            (directory / 'deploy/rolling.compose.json').write_text(json.dumps(overlay))
            (directory / 'current-release.env').write_text('SERVER_IMAGE=old\n')
            (directory / 'live.caddy').write_text('{$WEB_DOMAIN} {\n\treverse_proxy {\n\t\tdynamic a\n\t}\n}\n')
            obj = deploy_tests.deploy.Deployment(
                {'root': root, 'caddy_file': 'live.caddy', 'caddy_container': 'fixture-caddy',
                 'compose_file': 'compose.yml', 'project': 'fixture'},
                deploy_tests.payload(),
            )
            with patch.object(deploy_tests.deploy, 'command', return_value='fixture-container'):
                obj.prepare(deploy_tests.archive())
            candidate = json.loads((obj.directory / 'rolling.compose.json').read_text())['services']
            expected_probe = ['CMD', 'wget', '-q', '-T', '2', '-O', '/dev/null', 'http://127.0.0.1:8790/healthz']
            self.assertEqual(candidate[obj.services['api']]['deploy']['resources']['limits']['memory'], '768M')
            self.assertEqual(candidate[obj.services['api']]['environment']['GOMEMLIMIT'], '600MiB')
            self.assertEqual(candidate[obj.services['api']]['environment']['DB_MAX_OPEN_CONNS'], '${DB_MAX_OPEN_CONNS:-20}')
            self.assertEqual(candidate['worker']['deploy']['resources']['limits']['memory'], '896M')
            self.assertEqual(candidate['worker']['environment']['GOMEMLIMIT'], '750MiB')
            self.assertEqual(candidate['worker']['environment']['DB_MAX_OPEN_CONNS'], '${DB_MAX_OPEN_CONNS:-20}')
            self.assertEqual(candidate[obj.services['mcp']]['deploy']['resources']['limits']['memory'], '320M')
            self.assertEqual(candidate[obj.services['mcp']]['healthcheck']['test'], expected_probe)
            self.assertEqual(candidate[obj.services['public-mcp']]['deploy']['resources']['limits']['memory'], '160M')
            self.assertEqual(candidate[obj.services['public-mcp']]['healthcheck']['test'], expected_probe)

    def test_gateway_template_empty_and_verification_random(self):
        self.assertIn('AGENT_GATEWAY_SECRET=\n', (ROOT / '.env.example').read_text())
        with patch.dict(verification.os.environ, {'AGENT_GATEWAY_SECRET': 'do-not-inherit', 'LLM_BASE_URL': 'https://do-not-inherit.example', 'LLM_SETTINGS_ENCRYPTION_KEY': 'do-not-inherit'}):
            first, second = verification.environment(), verification.environment()
        self.assertGreaterEqual(len(first['AGENT_GATEWAY_SECRET']), 32)
        self.assertNotEqual(first['AGENT_GATEWAY_SECRET'], second['AGENT_GATEWAY_SECRET'])
        self.assertNotEqual(first['AGENT_GATEWAY_SECRET'], 'do-not-inherit')
        self.assertEqual(first['LLM_BASE_URL'], 'http://127.0.0.1:1/v1')
        self.assertNotIn('LLM_SETTINGS_ENCRYPTION_KEY', first)

    def test_caddy_exact_mcp_route_and_internal_deny(self):
        text = (ROOT / 'caddy/Caddyfile').read_text()
        self.assertEqual(text.count('@internalAgent path /agent-api /agent-api/*'), 3)
        self.assertEqual(text.count('handle @internalAgent {'), 3)
        self.assertIn('handle /mcp {', text)
        self.assertNotIn('handle /mcp/* {', text)
        self.assertIn('max_size 2MB', text)
        self.assertIn('header_up -X-Agent-Gateway-Key', text)
        self.assertIn('header_up -X-Agent-Client-IP', text)

    def test_public_mcp_is_on_web_domain_only(self):
        text = (ROOT / 'caddy/Caddyfile').read_text()
        web = text[text.index('{$WEB_DOMAIN} {'):text.index('{$API_DOMAIN} {')]
        self.assertIn('@publicMcp path /mcp', web)
        self.assertIn('reverse_proxy public-mcp-proxy:8790', web)
        self.assertIn('@publicMcpOther path /mcp/*', web)
        # The sub-path 404 carries the marker the deploy probe requires.
        self.assertIn('respond "opennavo-public-mcp-subpath" 404', web)
        admin = text[text.index('{$ADMIN_DOMAIN} {'):]
        self.assertIn('reverse_proxy mcp-proxy:8790', admin)

    def test_caddy_hides_internal_sitemap_feed(self):
        text = (ROOT / 'caddy/Caddyfile').read_text()
        api = text[text.index('{$API_DOMAIN} {'):text.index('{$ADMIN_DOMAIN} {')]
        # Only the web server reads the package sitemap feed, over api-ssr; the public API host answers 404 before proxying.
        self.assertIn('@internalSitemap path /api/v1/sitemap/packages\n\thandle @internalSitemap {\n\t\trespond 404', api)
        self.assertLess(api.index('handle @internalSitemap {'), api.index('handle @public {'))

    def test_admin_health_routes_are_json_before_the_spa_fallback(self):
        text = (ROOT / 'caddy/Caddyfile').read_text()
        admin = text[text.index('{$ADMIN_DOMAIN} {'):]
        route = '@adminHealth path /api/health /readyz\n\thandle @adminHealth {'
        self.assertIn(route, admin)
        health = admin[admin.index(route):admin.index('\thandle /admin-api/* {')]
        self.assertIn('\t\theader Content-Type application/json', health)
        self.assertIn('\t\troot * /srv/admin', health)
        self.assertIn('\t\tfile_server', health)
        self.assertLess(admin.index(route), admin.index('\thandle {'))

    def test_monitoring_requires_exactly_six_current_schedules(self):
        def responses(count):
            values = [
                {'data': {'activeTargets': [{'health': 'up', 'labels': {'job': job}}
                                            for job in ['api', 'api', 'asynq']]}},
                {'database': 'ok'}, {'dashboard': {'panels': [{}] * 12}},
                {'entries': [{}] * count},
            ]
            return [(200, {}, json.dumps(value).encode()) for value in values]
        with patch.object(verification, 'http', side_effect=responses(6)):
            verification.check_monitoring()
        for count in [5, 7, 8]:
            with self.subTest(count=count), patch.object(verification, 'http', side_effect=responses(count)):
                with self.assertRaises(AssertionError):
                    verification.check_monitoring()


if __name__ == '__main__':
    unittest.main()
