"""Real Chromium tests; fixtures contain no external accounts or services."""
import importlib.util
import json
import unittest
from pathlib import Path


class ObservationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from playwright.sync_api import sync_playwright
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(headless=True)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()

    def setUp(self):
        self.page = self.browser.new_page()

    def tearDown(self):
        self.page.close()

    def observation(self):
        self.assertIsNotNone(importlib.util.find_spec('browser_observation'), 'Visible browser observations are missing')
        from browser_observation import BrowserObservation
        return BrowserObservation(self.page)

    def fixture(self, mode='none'):
        self.page.goto(Path(__file__).parent.joinpath('fixtures/search-with-modal.html').as_uri() + '?modal=' + mode)
        if mode != 'none':
            self.page.locator('dialog').wait_for(state='visible')

    def test_compact_observation_keeps_targets_after_large_navigation(self):
        from browser_actions import execute_page_action
        links = ''.join(f'<li><a href="#nav{i}">Category {i}</a></li>' for i in range(60))
        self.page.set_content('<div><div><aside><nav><ul>'+links+'</ul></nav></aside>'
                              '<main><button onclick="this.textContent=&quot;Opened&quot;">Target book</button></main></div></div>')
        observation = self.observation()
        snapshot = execute_page_action(self.page, observation, 'observe', {'compact': True})
        self.assertEqual(len(snapshot['controls']), 61)
        self.assertTrue(all('selector' not in c for c in snapshot['controls']))
        target = next(c for c in snapshot['controls'] if c['name'] == 'Target book')
        observation.click({'ref': target['ref'], 'snapshot_id': snapshot['snapshot_id']})
        self.assertEqual(self.page.locator('button').inner_text(), 'Opened')

    def test_sensitive_fields_are_flagged_as_well_as_redacted(self):
        # Consumers read the flag; the literal marker is for people reading logs.
        from browser_observation import REDACTED
        self.fixture('login')
        snapshot = self.observation().snapshot()
        secret = next(c for c in snapshot['controls'] if c['type'] == 'password')
        self.assertTrue(secret['sensitive'])
        self.assertEqual(secret['value'], REDACTED)
        self.page.set_content('<input aria-label="Card" autocomplete="cc-number" value="4111"><input aria-label="Name" value="Ada">')
        controls = {c['name']: c for c in self.observation().snapshot()['controls']}
        self.assertTrue(controls['Card']['sensitive'])
        self.assertEqual(controls['Card']['value'], REDACTED)
        self.assertFalse(controls['Name']['sensitive'])
        self.assertEqual(controls['Name']['value'], 'Ada')

    def test_snapshot_carries_bounded_visible_text(self):
        from browser_observation import TEXT_BYTES
        self.page.set_content('<p>Results for London</p><p style="display:none">hidden</p><button>Go</button>'
                              + '<p>' + '很长的中文内容 ' * 2000 + '</p>')
        snapshot = self.observation().snapshot()
        self.assertIn('Results for London', snapshot['text'])
        self.assertNotIn('hidden', snapshot['text'])
        self.assertLessEqual(len(snapshot['text'].encode()), TEXT_BYTES)
        self.assertTrue(snapshot['text_truncated'])
        self.assertEqual(snapshot['controls'][0]['name'], 'Go')

    def test_observation_exposes_visible_named_controls_and_redacts_secrets(self):
        self.fixture('login')
        result = self.observation().snapshot()
        self.assertEqual(result['dialogs'][0]['kind'], 'login_required')
        self.assertNotIn('private-password', str(result))
        self.assertNotIn('hidden-secret', str(result))
        self.assertTrue(result['snapshot_id'])
        self.assertTrue(any(c['name'] == 'Password' for c in result['controls']))

    def test_ordinary_dialog_is_closed_then_original_click_runs_once(self):
        self.fixture('delayed')
        observation = self.observation()
        result = observation.click({'selector': '[name=destination]', 'timeout': 2000})
        self.assertTrue(result['ok'])
        self.assertEqual(result['recovery']['dismissed'], 'Got it')
        self.assertEqual(self.page.evaluate('window.clickCount'), 1)
        self.assertFalse(self.page.locator('dialog').is_visible())

    def test_login_and_unknown_dialogs_require_human_without_click(self):
        for mode, expected in [('login', 'login_required'), ('unknown', 'target_obscured')]:
            self.fixture(mode)
            observation = self.observation()
            with self.assertRaises(RuntimeError) as raised:
                observation.click({'selector': '[name=destination]', 'timeout': 500})
            self.assertEqual(raised.exception.code, expected)
            self.assertEqual(self.page.evaluate('window.clickCount'), 0)
            self.assertTrue(self.page.locator('dialog').is_visible())

    def test_refs_reject_navigation_and_changed_control_before_mutation(self):
        self.fixture()
        observation = self.observation()
        snapshot = observation.snapshot()
        target = next(c for c in snapshot['controls'] if c['name'] == 'Where')
        self.page.locator('[name=destination]').evaluate("el => el.setAttribute('aria-label', 'Other destination')")
        with self.assertRaises(RuntimeError) as raised:
            observation.resolve({'ref': target['ref'], 'snapshot_id': snapshot['snapshot_id']})
        self.assertEqual(raised.exception.code, 'stale_observation')
        self.fixture()
        with self.assertRaises(RuntimeError) as raised:
            observation.resolve({'ref': target['ref'], 'snapshot_id': snapshot['snapshot_id']})
        self.assertEqual(raised.exception.code, 'stale_observation')

    def test_native_select_dates_and_keyboard_produce_expected_form(self):
        self.fixture()
        observation = self.observation()
        self.page.locator('[name=destination]').fill('Los Angeles')
        self.page.locator('[name=checkin]').fill('2026-09-17')
        self.page.locator('[name=checkout]').fill('2026-09-20')
        observation.select_option({'selector': '[name=adults]', 'value': '2'})
        observation.press_key({'selector': '[name=parking]', 'key': 'Space'})
        self.assertTrue(self.page.locator('[name=parking]').is_checked())
        values = self.page.locator('form').evaluate('form => Object.fromEntries(new FormData(form))')
        self.assertEqual(values['adults'], '2')
        self.assertEqual(values['checkin'], '2026-09-17')
        self.assertEqual(values['checkout'], '2026-09-20')

    def test_dialog_reordering_cannot_retarget_a_reference_click(self):
        self.page.set_content('''<button id="target">Where</button><dialog open style="position:fixed;inset:0;width:100%;height:100%"><button id="dismiss">Got it</button></dialog>
          <script>window.targetClicks=0;window.otherClicks=0;
          target.onclick=()=>window.targetClicks++;
          dismiss.onclick=()=>{document.querySelector('dialog').remove();const b=document.createElement('button');b.textContent='Pay now';b.onclick=()=>window.otherClicks++;document.body.prepend(b);};</script>''')
        observation = self.observation()
        snapshot = observation.snapshot()
        target = next(c for c in snapshot['controls'] if c['name'] == 'Where')
        try:
            observation.click({'ref':target['ref'],'snapshot_id':snapshot['snapshot_id'],'timeout':500})
        except RuntimeError as error:
            self.assertEqual(error.code, 'stale_observation')
        self.assertEqual(self.page.evaluate('window.otherClicks'), 0)
        self.assertLessEqual(self.page.evaluate('window.targetClicks'), 1)

    def test_typing_does_not_require_observing_unchanged_form_fields_again(self):
        from browser_actions import execute_page_action
        self.fixture()
        observation = self.observation()
        snapshot = observation.snapshot()
        controls = {c['name']: c['ref'] for c in snapshot['controls']}
        for name, text in [('Where','Los Angeles'), ('Check in','2026-09-17'), ('Check out','2026-09-20')]:
            execute_page_action(self.page, observation, 'type', {'ref':controls[name], 'snapshot_id':snapshot['snapshot_id'], 'text':text})
        self.assertEqual(self.page.locator('[name=checkin]').input_value(), '2026-09-17')

    def test_identical_replacement_node_invalidates_old_reference(self):
        self.fixture()
        observation = self.observation()
        snapshot = observation.snapshot()
        target = next(c for c in snapshot['controls'] if c['name'] == 'Where')
        self.page.locator('[name=destination]').evaluate('el => el.replaceWith(el.cloneNode(true))')
        with self.assertRaises(RuntimeError) as raised:
            observation.resolve({'ref':target['ref'], 'snapshot_id':snapshot['snapshot_id']})
        self.assertEqual(raised.exception.code, 'stale_observation')

    def test_snapshot_refs_bind_nodes_before_a_queued_dom_replacement(self):
        self.page.set_content('<button id="target">Continue</button>')
        self.page.evaluate('''() => {
          window.otherClicks = 0;
          const target = document.querySelector('#target');
          // Re-render just after the observation's DOM-reading turn, before
          // another browser protocol request can capture reference handles.
          target.getBoundingClientRect = function () {
            const rect = Element.prototype.getBoundingClientRect.call(this);
            queueMicrotask(() => {
              const replacement = this.cloneNode(true);
              replacement.onclick = () => window.otherClicks++;
              this.replaceWith(replacement);
            });
            return rect;
          };
        }''')
        observation = self.observation()
        snapshot = observation.snapshot()
        with self.assertRaises(RuntimeError) as raised:
            observation.click({'ref': snapshot['controls'][0]['ref'],
                'snapshot_id': snapshot['snapshot_id'], 'timeout': 500})
        self.assertEqual(raised.exception.code, 'stale_observation')
        self.assertEqual(self.page.evaluate('window.otherClicks'), 0)

    def test_replacement_during_actionability_wait_never_clicks_new_target(self):
        self.page.set_content('''<button id="target" onclick="window.clicked='old'">Original</button>
          <div id="cover" style="position:fixed;inset:0;z-index:9;background:white"></div>''')
        observation = self.observation()
        snapshot = observation.snapshot()
        target = snapshot['controls'][0]
        self.page.evaluate('''() => setTimeout(() => {
          document.querySelector('#target').outerHTML = `<button id="target" onclick="window.clicked='wrong'">Different</button>`;
          document.querySelector('#cover').remove();
        }, 350)''')
        with self.assertRaises(Exception) as raised:
            observation.click({'ref':target['ref'], 'snapshot_id':snapshot['snapshot_id'], 'timeout':2000})
        self.assertEqual(raised.exception.code, 'stale_observation')
        self.assertIsNone(self.page.evaluate('window.clicked'))

    def test_form_refs_do_not_retarget_while_waiting_for_enabled_controls(self):
        from browser_actions import execute_page_action
        fixtures = [
            ('type', '<input aria-label="Original" disabled>', '<input aria-label="Different" oninput="window.changed=true">', {'text':'private input'}),
            ('select_option', '<select aria-label="Original" disabled><option value="a">A</option><option value="b">B</option></select>', '<select aria-label="Different" onchange="window.changed=true"><option value="a">A</option><option value="b">B</option></select>', {'value':'b'}),
        ]
        for action, original, replacement, args in fixtures:
            with self.subTest(action=action):
                self.page.set_content('<main>' + original + '</main>')
                self.page.evaluate('window.changed = false')
                observation = self.observation()
                snapshot = observation.snapshot()
                self.page.evaluate('(html) => setTimeout(() => document.querySelector("main").innerHTML = html, 200)', replacement)
                with self.assertRaises(Exception):
                    execute_page_action(self.page, observation, action,
                        {**args, 'ref':snapshot['controls'][0]['ref'], 'snapshot_id':snapshot['snapshot_id'], 'timeout':1000})
                self.assertFalse(self.page.evaluate('window.changed'))

    def test_notice_recovery_never_clicks_replacement_during_actionability_wait(self):
        self.page.set_content('''<button id="target" onclick="window.targetClicks++">Where</button>
          <dialog open style="position:fixed;inset:0;width:100%;height:100%">
            <button id="dismiss">Got it</button>
          </dialog>
          <script>window.targetClicks=0;window.otherClicks=0;</script>''')
        observation = self.observation()
        snapshot = observation.snapshot

        def snapshot_then_replace_dismiss(*args):
            result = snapshot(*args)
            # A notice can be re-rendered while the browser waits for its
            # dismissal control to stop animating. Coordinate at the observed
            # boundary so the test exercises the actual Chromium action wait.
            self.page.evaluate('''() => {
              const button = document.querySelector('#dismiss');
              if (!button) return;
              button.animate([{transform:'translateX(0)'}, {transform:'translateX(80px)'}],
                {duration:100, iterations:Infinity});
              setTimeout(() => button.outerHTML =
                '<button onclick="window.otherClicks++">Pay now</button>', 150);
            }''')
            return result

        observation.snapshot = snapshot_then_replace_dismiss
        with self.assertRaises(Exception):
            observation.click({'selector': '#target', 'timeout': 500})
        self.assertEqual(self.page.evaluate('window.otherClicks'), 0)
        self.assertEqual(self.page.evaluate('window.targetClicks'), 0)

    def test_notice_recovery_keeps_snapshot_node_identity(self):
        self.page.set_content('''<button id="target" onclick="window.targetClicks++">Where</button>
          <dialog open style="position:fixed;inset:0;width:100%;height:100%">
            <button id="dismiss">Got it</button>
          </dialog>''')
        self.page.evaluate('''() => {
          window.targetClicks = 0; window.otherClicks = 0;
          const dismiss = document.querySelector('#dismiss');
          dismiss.getBoundingClientRect = function () {
            const rect = Element.prototype.getBoundingClientRect.call(this);
            queueMicrotask(() => {
              const replacement = this.cloneNode(true);
              replacement.onclick = () => window.otherClicks++;
              this.replaceWith(replacement);
            });
            return rect;
          };
        }''')
        with self.assertRaises(RuntimeError) as raised:
            self.observation().click({'selector': '#target', 'timeout': 500})
        self.assertEqual(self.page.evaluate('window.otherClicks'), 0)
        self.assertEqual(self.page.evaluate('window.targetClicks'), 0)
        self.assertEqual(raised.exception.code, 'stale_observation')

    def test_large_full_page_screenshot_reports_actual_viewport_downgrade(self):
        from browser_actions import execute_page_action
        self.page.set_viewport_size({'width':1280,'height':720})
        self.page.set_content('<canvas width="1280" height="3000"></canvas>')
        self.page.evaluate('''() => {
          const canvas = document.querySelector('canvas'), context = canvas.getContext('2d');
          const image = context.createImageData(canvas.width, canvas.height);
          let seed = 123456;
          for (let i=0; i<image.data.length; i+=4) {
            seed = (Math.imul(seed,1664525)+1013904223)>>>0;
            image.data[i]=seed&255; image.data[i+1]=(seed>>>8)&255; image.data[i+2]=(seed>>>16)&255; image.data[i+3]=255;
          }
          context.putImageData(image,0,0);
        }''')
        result = execute_page_action(self.page, self.observation(), 'screenshot', {'full_page':True})
        self.assertLess(result['bytes'],700000)
        self.assertTrue(result['requested_full_page'])
        self.assertFalse(result['full_page'])
        self.assertEqual(result['screenshot_scope'],'viewport')
        self.assertEqual(result['downgrade_reason'],'image_size_budget')

    def test_large_forms_have_bounded_observations_and_can_be_scoped(self):
        self.page.set_content('<form id="large">' + ''.join(f'<label>Field {i}<select>' + ''.join(f'<option value="{j}">{"Choice " * 25}{j}</option>' for j in range(30)) + '</select></label>' for i in range(100)) + '</form><form id="small"><button>Last control</button></form>')
        observation = self.observation()
        snapshot = observation.snapshot()
        self.assertLess(len(json.dumps(snapshot).encode()), 32000)
        self.assertTrue(snapshot['truncated'])
        self.assertEqual(observation.snapshot('#small')['controls'][0]['name'], 'Last control')

    def test_deep_calendar_keeps_later_dates_and_refs_without_unusable_selectors(self):
        self.page.set_content('<button id="help">Help</button>' + '<div>' * 90
            + '<section aria-label="September 2026">'
            + ''.join(f'<button id="day{day}" aria-label="September {day}, 2026" '
                f'onclick="window.selectedDay={day}">{day}</button>' for day in range(1, 31))
            + '</section>' + '</div>' * 90)
        observation = self.observation()
        snapshot = observation.snapshot()
        controls = {control['name']: control for control in snapshot['controls']}
        self.assertIn('September 17, 2026', list(controls),
            f"Only {len(controls)} controls fit; longest emitted selector: "
            f"{max(len(control.get('selector', '')) for control in controls.values())}")
        self.assertIn('September 20, 2026', controls)
        self.assertEqual(len(controls), 31)
        self.assertFalse(snapshot['truncated'])
        self.assertLess(len(json.dumps(snapshot).encode()), 22000)
        self.assertTrue(all(len(control['selector']) <= 500
            for control in controls.values() if 'selector' in control))
        self.assertEqual(self.page.locator(controls['Help']['selector']).inner_text(), 'Help')
        target = controls['September 17, 2026']
        self.assertNotIn('selector', target)
        observation.click({'ref': target['ref'], 'snapshot_id': snapshot['snapshot_id']})
        self.assertEqual(self.page.evaluate('window.selectedDay'), 17)

        # Omitting a public selector must preserve the original node binding,
        # including rejection of an identically described replacement.
        snapshot = observation.snapshot()
        target = next(control for control in snapshot['controls']
            if control['name'] == 'September 20, 2026')
        self.page.locator('#day20').evaluate('el => el.replaceWith(el.cloneNode(true))')
        with self.assertRaises(RuntimeError) as raised:
            observation.click({'ref': target['ref'], 'snapshot_id': snapshot['snapshot_id']})
        self.assertEqual(raised.exception.code, 'stale_observation')
        self.assertEqual(self.page.evaluate('window.selectedDay'), 17)

    def test_deep_reference_recovery_errors_keep_private_selectors_out_of_output(self):
        self.page.set_content('<div>' * 90 + '''
          <button id="target">Where</button>
          <dialog open style="position:fixed;inset:0;width:100%;height:100%">
            <button id="dismiss">Got it</button>
          </dialog>
          <script>
            dismiss.onclick = () => {
              document.querySelector('dialog').remove();
              target.insertAdjacentHTML('beforebegin', '<button>Pay now</button>');
            };
          </script>''' + '</div>' * 90)
        observation = self.observation()
        snapshot = observation.snapshot()
        target = next(control for control in snapshot['controls'] if control['name'] == 'Where')
        with self.assertRaises(RuntimeError) as raised:
            observation.click({'ref': target['ref'], 'snapshot_id': snapshot['snapshot_id'], 'timeout': 500})
        self.assertEqual(raised.exception.code, 'stale_observation')
        self.assertIsNotNone(raised.exception.observation)
        selectors = [control['selector'] for control in raised.exception.observation['controls']
            if 'selector' in control]
        self.assertTrue(all(len(selector) <= 500 for selector in selectors))


    def test_unicode_dialogs_and_deep_selectors_stay_within_tool_budget(self):
        nesting = '<div>' * 90
        self.page.set_content(nesting + ''.join('<div role="dialog"><h2>登录</h2><p>' + '界' * 1500 + '</p><input type="password"><button>' + '界' * 170 + '</button></div>' for _ in range(5)) + '</div>' * 90)
        snapshot = self.observation().snapshot()
        self.assertLessEqual(len(json.dumps(snapshot).encode()), 32000)
        self.assertEqual(len(snapshot['dialogs']), 5)
        self.assertTrue(all(dialog['kind'] == 'login_required' for dialog in snapshot['dialogs']))
        self.assertTrue(all(not dialog['dismiss_controls'] for dialog in snapshot['dialogs']))


if __name__ == '__main__':
    unittest.main()
