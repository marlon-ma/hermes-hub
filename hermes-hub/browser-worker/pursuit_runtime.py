"""Wire a bounded Jev run to each worker's existing guarded dispatcher."""
from browser_observation import ObservationError
from browser_pursue import pursue
from decision_client import DecisionClient, DecisionUnavailable
from text_client import TextClient


def validate_args(args):
    goal = args.get('goal')
    steps = args.get('max_steps', 15)
    if (set(args) - {'goal', 'max_steps'} or not isinstance(goal, str)
            or not 1 <= len(goal.strip()) <= 8000 or type(steps) is not int
            or not 1 <= steps <= 40):
        raise ObservationError('invalid_pursuit', 'Use a goal of 1–8000 characters and max_steps of 1–40.')
    return goal.strip(), steps


def run_pursuit(args, *, dispatch, guard):
    goal, steps = validate_args(args)
    guard()
    try:
        client = DecisionClient(browser_service=True)
    except DecisionUnavailable as error:
        raise ObservationError('decision_unavailable', str(error)) from error
    latest = {}

    def observe():
        nonlocal latest
        guard()
        latest = dispatch({'action': 'observe', 'args': {'compact': True}})
        return latest

    def execute(action):
        guard()  # model/text calls can outlive a pause, takeover or policy change
        return dispatch(action)

    def decide(*values):
        try:
            return client.decide(*values)
        except DecisionUnavailable as error:
            raise ObservationError('decision_unavailable', str(error)) from error

    result = pursue(goal, observe=observe, decide=decide, execute=execute,
                    write_text=lambda context: TextClient().write_text(context),
                    max_steps=steps, max_decisions=steps, return_errors=True)
    result['observation'] = latest
    return result


def check_policy(worker, session, current_url):
    """Re-read mutable policy; the session dispatcher checks identity and intent."""
    from browser_worker import domain_allowed
    from urllib.parse import urlsplit
    policies = worker.rest('GET', f"agent_browser_policies?installation_id=eq.{session['installation_id']}&select=*&limit=1") or []
    policy = policies[0] if policies else {}
    if (not policy.get('enabled') or session.get('action_level', 0) < 2
            or policy.get('maximum_action_level', 0) < 2):
        raise ObservationError('pursuit_not_approved', 'Pursue requires an authorized level-2 session and enabled level-2 policy.')
    if session.get('provider') == 'agent_browser' and '*' not in (policy.get('allowed_domains') or []):
        raise ObservationError('local_pursuit_requires_unrestricted_policy', 'Use the isolated browser for pursue with a domain allowlist; local Chrome has no enforcing proxy.')
    host = urlsplit(current_url).hostname
    if not host or not domain_allowed(host, policy.get('allowed_domains') or []):
        raise ObservationError('domain_not_allowed', 'The current page is outside the browser policy.')
