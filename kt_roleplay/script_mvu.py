"""Process a single MVU update, with isolated card listeners and no intermediate save."""

import json
from time import perf_counter

from .mvu import MvuChange, apply_changes
from .mvu_legacy import apply_literal_update, read_update
from .script_values import assert_js_numbers, validated_script_values
from .script_vm import VmFailure, load_context, read_result

_STARTED = 'mag_variable_update_started'
_PARSED = 'mag_command_parsed'
_UPDATED = 'mag_variable_updated'
_ENDED = 'mag_variable_update_ended'


def _path(parts: list[str]) -> str:
    # Keep common dot paths readable and preserve literal segments containing dots/brackets.
    result = ''
    for part in parts:
        if any(c in part for c in '.[]\\\"\'') or not part:
            result += '[' + json.dumps(part, ensure_ascii=False) + ']'
        else:
            result += ('.' if result else '') + part
    return result


def execute_update(payload: dict) -> dict:
    import quickjs

    before = payload['values']
    listeners = {name: [] for name in (_STARTED, _PARSED, _UPDATED, _ENDED)}
    assert_js_numbers(before)
    deadline = perf_counter() + 1.0
    def check_time():
        if perf_counter() >= deadline:
            raise ValueError('MVU listener transaction exceeded its time limit')
    inactive = {}
    button_results = {}
    skipped: list[str] = []
    for script in payload['scripts']:
        try:
            if perf_counter() >= deadline:
                raise VmFailure('script_limit')
            context = load_context({**script, 'values': before, 'event': 'mvu', 'args': None}, deadline)
        except (VmFailure, quickjs.JSException):
            skipped.append(script['id'])
            continue
        inactive[script['id']] = json.loads(context.eval('__kt_card_worker.inactiveEvents()'))
        button_results[script['id']] = context.eval('__kt_card_worker.publishedButtons')
        has = context.eval('__kt_card_worker.hasMvu')
        call = context.eval('__kt_card_worker.mvu')
        for name, handlers in listeners.items():
            if has(name):
                handlers.append((script['id'], context, call))

    deadline = perf_counter() + 1.0

    def emit(name, state, detail):
        for number, (script_id, context, call) in enumerate(listeners[name], 1):
            try:
                check_time()
                assert_js_numbers(state)
                assert_js_numbers(detail)
                if name == _ENDED:
                    detail['forwardDisplay'] = number < len(listeners[name])
                call(name, json.dumps(state, allow_nan=False), json.dumps(detail, allow_nan=False))
                result = read_result(context, deadline)
                if result.get('status') != 'ok':
                    raise VmFailure('script_error')
                state = validated_script_values(state, result['values'])
                if name == _PARSED:
                    selected = result.get('commands')
                    if not isinstance(selected, list):
                        raise ValueError('Expected a list of retained commands')
                    rows = iter(zip(detail['indices'], detail['commands'], strict=True))
                    keep = []
                    for command in selected:
                        index = next((i for i, row in rows if row == command), None)
                        if index is None:
                            raise ValueError('Command listeners may only remove literal commands')
                        keep.append(index)
                    detail.update(commands=selected, indices=keep)
                elif name == _ENDED and detail['forwardDisplay']:
                    detail['display'] = result['display']
            except (ValueError, RecursionError, quickjs.JSException) as exc:
                raise ValueError(f'MVU listener {script_id} failed at {name}; update not applied') from exc
        return state

    def filter_commands(state, commands, text):
        detail = {'commands': commands, 'text': text, 'indices': list(range(len(commands)))}
        return emit(_PARSED, state, detail), detail['indices']

    def changed(state, parts, old, new):
        return emit(_UPDATED, state, {'path': _path(parts), 'old': old, 'next': new})

    state = emit(_STARTED, before, None)
    observer = changed if listeners[_UPDATED] else None
    update = payload['update']
    if isinstance(update, str):
        state = apply_literal_update(state, update, observe=observer,
                                     command_filter=filter_commands if listeners[_PARSED] else None,
                                     schema=payload['schema'], create=payload['create'])
    else:
        changes = [MvuChange.model_validate(x) for x in update]
        if listeners[_PARSED]:
            # A typed call has no original message. Render real, reversible literal commands
            # for the filter instead of inventing empty source text or an ambiguous path.
            arguments = [([_path(c.path[:-1]), c.path[-1], c.value] if c.op == 'assign' else
                          [_path(c.path)] if c.op == 'remove' else [_path(c.path), c.value]) for c in changes]
            lines = [f'_.{c.op}(' + ', '.join(json.dumps(v, ensure_ascii=False) for v in args) + ');'
                     for c, args in zip(changes, arguments, strict=True)]
            body = '\n'.join(lines)
            parsed = read_update(body)
            if [(p.op, p.path, p.args) for p in parsed] != [(c.op, c.path[:-1] if c.op == 'assign' else c.path, args[1:]) for c, args in zip(changes, arguments, strict=True)]:
                raise ValueError('This typed path cannot be represented for the command-parsed listener')
            state, keep = filter_commands(state, [p.command for p in parsed], f'<UpdateVariable>\n{body}\n</UpdateVariable>')
            changes = [changes[i] for i in keep]
        state = apply_changes(state, changes, observe=observer, schema=payload['schema'])
    state = emit(_ENDED, state, {'before': before, 'display': state})
    published = {}
    for script_id, read in button_results.items():
        if rows := read():
            published[script_id] = json.loads(rows)
    return {'status': 'ok', 'values': state, 'inactive': inactive, 'buttons': published, 'skippedListeners': skipped}
