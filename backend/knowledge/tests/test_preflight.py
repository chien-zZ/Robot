import hashlib

import pytest

from test_folders import headers


URL = '/v1/documents/preflight'


def item(key='1', content=b'new', filename='guide.md', path=()):
    return {'key': key, 'folder_path': list(path), 'filename': filename, 'digest': hashlib.sha256(content).hexdigest()}


def preflight(client, items, folder=None, visibility='workspace', **caller):
    return client.post(URL, headers=headers(**caller), json={'folder_id': folder, 'visibility': visibility, 'items': items})


def upload(client, content, folder=None, visibility='workspace', **caller):
    params = {'filename': 'guide.md', 'visibility': visibility}
    if folder:
        params['folder_id'] = folder
    response = client.post('/v1/documents', headers=headers(**caller), params=params, content=content)
    assert response.status_code == 200
    return response.json()['id']


def test_target_paths_duplicate_precedence_and_ambiguous_names(client):
    root = client.post('/v1/folders', headers=headers(), json={'name': 'top'}).json()['id']
    child = client.post('/v1/folders', headers=headers(), json={'name': 'empty', 'parent_id': root}).json()['id']
    other = upload(client, b'# Original', child, principal='other')
    mine = upload(client, b'# Mine', root)
    items = [item('duplicate', b'# Original'), item('conflict'), item('foreign', path=['empty']), item('ok', path=['missing'])]
    result = preflight(client, items, root)
    assert result.status_code == 200
    assert result.json()['existing_folders'] == [['empty']]
    matches = result.json()['matches']
    assert matches['duplicate']['status'] == 'duplicate'
    assert matches['duplicate']['existing_document'] == {
        'id': other, 'name': 'guide.md', 'filename': 'guide.md', 'folder_path': ['top', 'empty'], 'can_manage': False,
    }
    assert matches['conflict']['existing_document']['id'] == mine
    assert matches['conflict']['existing_document']['can_manage']
    assert matches['foreign']['status'] == 'conflict' and not matches['foreign']['existing_document']['can_manage']
    assert matches['ok'] == {'status': 'ok'}
    upload(client, b'# New version', root)
    assert preflight(client, [item()], root).json()['matches']['1']['ambiguous']


def test_visibility_owner_and_workspace(client):
    secret = b'# private data'
    upload(client, secret, visibility='private', principal='other')
    items = [item('digest', secret), item('name')]
    allowed = preflight(client, items, visibility='private', principal='other').json()['matches']
    assert [allowed[k]['status'] for k in ('digest', 'name')] == ['duplicate', 'conflict']
    for visibility, caller in [('workspace', {'principal': 'other'}), ('private', {}), ('private', {'principal': 'other', 'workspace': 'other'})]:
        result = preflight(client, items, visibility=visibility, **caller)
        assert result.json()['matches'] == {k: {'status': 'ok'} for k in ('digest', 'name')}
    assert preflight(client, items, role='reader').status_code == 403
    assert preflight(client, items, 'f' * 32).status_code == 404


@pytest.mark.parametrize('items', [[], [item(), item()], [item(path=['..'])], [item(filename='a/b.md')],
                                   [dict(item(), digest='123')], [item(str(i)) for i in range(201)]])
def test_malformed_batch(client, items):
    assert preflight(client, items).status_code == 422


def test_body_limit_and_maximum_batch(client):
    assert client.post(URL, headers=headers(), content=b' ' * (128 * 1024 + 1)).status_code == 413
    result = preflight(client, [item(str(i)) for i in range(200)])
    assert result.status_code == 200
    assert len(result.json()['matches']) == 200
