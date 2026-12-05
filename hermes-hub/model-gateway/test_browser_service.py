import io
import unittest
from unittest import mock
import test_gateway as fixtures
gateway = fixtures.gateway


class BrowserServiceTest(unittest.TestCase):
    def setUp(self):
        fixtures.GatewayConfigTest.setUp(self)
        self.addCleanup(self.directory.cleanup)
        with mock.patch.dict(gateway.os.environ, fixtures.GatewayConfigTest.environment(self), clear=True):
            self.config = gateway.GatewayConfig()

    def request(self, path, route, decision=None, body=b'{}'):
        self.config.routes.load()
        self.config.routes.routes[gateway.token_digest('runtime-token')] = route
        handler = gateway.ModelGatewayHandler.__new__(gateway.ModelGatewayHandler)
        handler.command, handler.path = 'POST', path
        handler.headers = {'Authorization':'Bearer runtime-token','Content-Length':str(len(body))}
        handler.rfile, handler.wfile = io.BytesIO(body), io.BytesIO()
        handler.send_response = mock.Mock()
        handler.send_header = mock.Mock()
        handler.end_headers = mock.Mock()
        connection = mock.Mock()
        response = connection.getresponse.return_value
        response.status, response.reason = 200, 'OK'
        response.getheaders.return_value = [('Content-Type','application/json')]
        response.read1.side_effect = [b'{}', b'']
        response.read.return_value = b'{}'
        response.getheader.return_value = 'application/json'
        with mock.patch.object(gateway,'CONFIG',self.config,create=True), mock.patch.object(gateway,'LEDGER',None), \
             mock.patch.object(gateway,'DECISION',decision), \
             mock.patch.object(gateway.http.client,'HTTPSConnection',return_value=connection), \
             mock.patch.object(gateway,'resolve_personal_upstream') as personal:
            handler.proxy()
        return handler.send_response.call_args.args[0], connection, personal

    def test_personal_or_ordinary_runtime_cannot_use_browser_service_paths(self):
        for route in ({'model_source':'personal','browser_service':True}, {'model_source':'company'}):
            for path in ('/v1/browser/decisions','/v1/browser/text'):
                status, connection, personal = self.request(path,route)
                self.assertEqual(status,403)
                connection.request.assert_not_called()
                personal.assert_not_called()

    def test_company_browser_text_uses_chat_upstream(self):
        status, connection, personal = self.request('/v1/browser/text',
            {'model_source':'company','browser_service':True,'runtime_id':'browser-service','workspace_mode':'company'})
        self.assertEqual(status,200)
        self.assertEqual(connection.request.call_args.args[1],'/v1/chat/completions')
        personal.assert_not_called()

    def test_browser_decision_unconfigured_is_503_after_auth(self):
        status, _, _ = self.request('/v1/browser/decisions',{'model_source':'company','browser_service':True})
        self.assertEqual(status,503)

    def test_separate_service_routes_survive_runtime_route_rebuild(self):
        import json
        service_path = self.routes_path.with_name('browser-routes.json')
        service_path.write_text(json.dumps({'token_hashes':{gateway.token_digest('service-token'):{'browser_service':True,'model_source':'company','runtime_id':'sponsor','workspace_mode':'company'}}}))
        service_path.chmod(0o600)
        environment = fixtures.GatewayConfigTest.environment(self)
        environment['MODEL_GATEWAY_BROWSER_ROUTES_FILE'] = str(service_path)
        with mock.patch.dict(gateway.os.environ,environment,clear=True):
            config = gateway.GatewayConfig()
        self.routes_path.write_text(json.dumps({'token_hashes':{'another':{'model_source':'personal'}}}))
        self.assertEqual(config.browser_routes.resolve('service-token')['runtime_id'],'sponsor')
        self.assertIsNone(config.routes.resolve('service-token'))

    def test_both_decision_paths_use_canonical_openrouter_configuration(self):
        with mock.patch.dict(gateway.os.environ, {
            'DECISION_MODEL_URL': 'https://openrouter.ai/api/alpha/decisions',
            'DECISION_MODEL_API_KEY': 'test-company-decision-key',
        }, clear=True):
            decision = gateway.DecisionConfig({'openrouter.ai'})
        for path, route in (
            ('/v1/browser/decisions', {'model_source':'company', 'browser_service':True}),
            ('/v1/systemone', {'model_source':'personal', 'runtime_id':'personal-runtime'}),
        ):
            with self.subTest(path=path):
                status, connection, personal = self.request(path, route, decision)
                self.assertEqual(status, 200)
                self.assertEqual(connection.request.call_args.args[1], '/api/alpha/decisions')
                self.assertEqual(connection.request.call_args.kwargs['headers']['Authorization'],
                                 'Bearer test-company-decision-key')
                personal.assert_not_called()

    def test_generic_model_alias_maps_to_openrouter_model(self):
        import json
        with mock.patch.dict(gateway.os.environ, {
            'DECISION_MODEL_URL': 'https://openrouter.ai/api/alpha/decisions',
            'DECISION_MODEL_API_KEY': 'test-company-decision-key',
        }, clear=True):
            decision = gateway.DecisionConfig({'openrouter.ai'})
        status, connection, _ = self.request('/v1/systemone', {'model_source':'company'},
            decision, b'{"model":"jev-latest","state":"hello","questions":{}}')
        self.assertEqual(status, 200)
        payload = json.loads(connection.request.call_args.kwargs['body'])
        self.assertEqual(payload['model'], 'typesafe/jev-1.13')
        self.assertEqual(payload['state'], 'hello')
