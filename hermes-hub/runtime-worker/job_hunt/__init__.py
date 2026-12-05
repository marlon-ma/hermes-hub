"""Job Hunt: the six-stage autonomous application pipeline.

Stages, in order: discover, score, tailor, apply, follow up, report.

The split across processes follows what each stage needs:

  * `sources` and `matching` are pure HTTP and pure functions, so they run on
    the worker host where the Supabase credentials already live;
  * `judge` needs a model, so it runs inside the owner's personal container
    through the model-gateway (same arrangement as personal_import);
  * `apply` needs a browser or a mail account, both of which the owner already
    has wired up — the browser worker and personal Composio.

Nothing in this package holds a credential of its own.
"""
