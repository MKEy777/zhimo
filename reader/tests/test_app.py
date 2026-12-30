"""Reader integration checks against the local course, with temporary learning data."""
from pathlib import Path
import re

import pytest
from fastapi.testclient import TestClient

from reader.backend.app import LocateArgs, _locate, make_app
from reader.backend.types import Document
from reader.backend import retrieval
from reader.backend.store import NoteConflict, Store


@pytest.fixture(scope="module")
def app(tmp_path_factory):
    return make_app(tmp_path_factory.mktemp('zhimo-integration'))


@pytest.fixture
def client(app):
    with TestClient(app, headers={"X-Zhimo": app.state.token}) as connection:
        yield connection


def test_catalog_order_resources_and_links(app, client):
    catalog = app.state.catalog
    assert [len(ids) for ids in catalog.sequence] == [21, 66, 12, 8]
    assert catalog.sequence[0] == [
        'ch00', 'ch01', 'ch02', 'ch03', 'map1', 'ch04', 'ch05', 'ch06', 'ch07', 'ch08',
        'map2', 'ch09', 'ch10', 'map3', 'ch11', 'ch12', 'map4', 'ch13', 'map5', 'analysis', 'method',
    ]
    assert [len(g['ids']) for g in catalog.rounds[1]['groups']] == [14, 18, 17, 17]
    assert catalog.sequence[2] == ['b01', 'b02-1', 'b02-2', 'b02-3'] + [f'b{i:02}' for i in range(3,11)]
    assert [book['id'] for book in catalog.books if book['ref']] == ['b11', 'b12']
    assert len(catalog.docs['ch13'].meta['questions']) == 12
    assert all(len(catalog.docs[f'ch{i:02}'].meta['questions']) == 2 for i in range(1,13))
    assert all(catalog.docs[f'ch{i:02}'].toc for i in range(4,9))
    concepts = set(catalog.sequence[1])
    assert concepts == {v for c in catalog.claims for v in c['concepts']}
    claims = {c['book']+':'+c['id'] for c in catalog.claims}
    for id in catalog.sequence[3]:
        doc = catalog.docs[id]
        assert doc.meta['challenge'] and doc.meta['evidence']
        assert set(doc.meta['evidence']) <= claims
    for concept in catalog.concepts:
        assert all(concept.meta.get(k) for k in ('mechanism','definition','boundary','parent','sources'))
        assert concept.id in catalog.docs[concept.meta['parent']].meta['concepts']
        for field in ('upstream','downstream','related','conflicts'):
            assert set(concept.meta[field]) <= concepts
    assert client.get('/api/plan').json() == catalog.rounds
    for doc in catalog.docs.values():
        assert doc.blocks
        assert all(0 <= item['i'] < len(doc.blocks) for item in doc.toc)
        for block in doc.blocks:
            for link in re.findall(r'href="#doc-([^"]+)"',block.get('html','')):
                assert link in catalog.docs or link in ('@concepts','@library')
            for number, index in block.get('refs',{}).items():
                assert doc.blocks[index]['text'].startswith('['+number+']')
                assert doc.blocks[index]['unit'] == block['unit']
    assert sum(bool(b.get('refs')) for d in catalog.docs.values() for b in d.blocks) > 100


def test_local_session_and_restore_reject_stale_writes(app, client):
    state = client.get('/api/state').json()
    assert client.get('/api/state', headers={'X-Zhimo':'wrong'}).status_code == 403
    assert client.patch('/api/settings', json={'theme':'green'}, headers={'origin':'https://example.invalid'}).status_code == 403
    assert client.get('/api/state').json() == state
    backup = client.post('/api/backups').json()
    client.put('/api/notes/pending',json={'text':'尚未恢复'}).raise_for_status()
    client.post('/api/backups/'+backup['name']+'/restore').raise_for_status()
    assert client.put('/api/notes/pending',json={'text':'迟到的写入'}).status_code == 403
    assert client.get('/api/state',headers={'X-Zhimo':app.state.token}).json() == state


def test_stale_editor_never_overwrites_newer_text_or_privacy(tmp_path):
    store = Store(tmp_path)
    initial = store.set_note('x', {'text':'旧正文'})
    note = store.set_note('x', {**initial, '_writer':'tab-one','_sequence':2, 'text':'新正文', 'private':True})
    stale = {**initial, '_writer':'tab-one', '_sequence':1}
    assert store.set_note('x', stale) == note
    with pytest.raises(NoteConflict):
        store.set_note('x', {**stale,'_writer':'tab-two'})
    assert store.notes() == [note]
    assert '_writer' not in note
    saved = store.set_note('x', {**note, '_writer':'tab-two', '_sequence':3, 'tags':['新标签']})
    assert saved['text'] == '新正文' and saved['private']


def test_relocate_all_selected_paragraphs_or_keep_pending():
    doc = Document('a','测试','chapter',Path('a.md'))
    doc.blocks = [{'text':s, 'line':i+1} for i,s in enumerate(['前言','😀新前缀：原始段落','下一段','结语'])]
    doc.finish()
    pos = LocateArgs.model_validate({
        'doc':'a','i':0, 'quote':'原始段落','hash':'before',
        'parts':[{'i':0,'hash':'before','from':0,'text':'原始段落'},
                 {'i':1,'hash':'before2','from':0,'text':'下一段'}]})
    reply = _locate(doc,pos)
    assert reply['exact'] and reply['loc']['offset'] == 6
    assert [(part['i'],part['from'],part['to']) for part in reply['parts']] == [(1,6,10),(2,0,3)]
    assert reply['parts'][0]['hash'] == doc.blocks[1]['hash']
    doc.blocks[2]['text'] = '信息有变'
    doc.finish()
    assert not _locate(doc,pos)['exact']
    doc.blocks[2]['text'] = '前言'
    doc.finish()
    ambiguous = LocateArgs(doc='a', quote='前言')
    assert _locate(doc,ambiguous)['alternatives'] == [0,2]
    ambiguous.before = doc.blocks[1]['hash']
    assert _locate(doc,ambiguous)['i'] == 2


def test_end_markers_do_not_leak_into_other_pages(tmp_path):
    store = Store(tmp_path)
    store.set_progress('b02-1',{'pos':{'doc':'b02-1','i':7069,'end':True}})
    start = store.set_progress('b02-1',{'pos':{'doc':'b02-1','i':0}})
    assert 'end' not in start['pos']
    store.set_review('b02-1',{'enabled':True,'stage':0})
    reviewed = store.set_review('b02-1',{'enabled':True,'stage':1,'completed':True})
    assert len(reviewed['history']) == 1 and 'completed' not in reviewed


def test_search_fallback_scopes_and_original_spelling(monkeypatch, client):
    monkeypatch.setattr(retrieval,'qmd_models_ready',lambda:{'ready':False})
    response = client.post('/api/search',json={'query':'社会必要劳动时间','scope':'all','hybrid':True}).json()
    assert response['mode']=='fallback'
    assert {'ch02','b02-1'} <= {hit['doc'] for hit in response['hits']}
    query = {'query':'劳动边际生产力','scope':'book:b10','hybrid':False}
    if retrieval.sys.platform == 'win32':
        hits = client.post('/api/search',json=query).json()['hits']
        assert hits and all(h['doc']=='b10' and h['quote']=='勞動邊際生產力' for h in hits)
    assert client.post('/api/search',json={'query':' '}).json()['hits']==[]
    assert client.post('/api/search',json={'query':''}).status_code==422
    assert client.get('/api/documents/b02-1/blocks?start=70&limit=30').status_code==200
    assert client.get('/api/documents/missing').status_code==404

def test_filtered_markdown_uses_current_titles_and_never_exports_trash(client):
    note = client.put('/api/notes/read',json={'doc':'ch04','kind':'note','text':'资本是怎样计量的？',
                                              'loc':{'i':2},'private':True}).json()
    client.put('/api/notes/unrelated',json={'doc':'ch05','text':'不在筛选范围内'}).raise_for_status()
    client.put('/api/notes/trash',json={'doc':'ch06','text':'回收站记录','deleted':True}).raise_for_status()
    item = {'id':'read', 'updated':note['updated'], 'private':True}
    text = client.post('/api/export/markdown',json=[item,item]).text
    assert '资本在计量什么 · 第 3 段' in text and '批注 · 私密' in text
    assert text.count('资本是怎样计量的？') == 1
    assert '不在筛选范围内' not in text and '回收站记录' not in text
    assert '不在筛选范围内' in client.get('/api/export/markdown').text
    assert client.post('/api/export/markdown',json=[{**item,'private':False}]).status_code == 409
    assert client.post('/api/export/markdown',json=['read']).status_code == 422
    client.put('/api/notes/read',json={'text':'其他窗口的新内容'}).raise_for_status()
    stale = client.post('/api/export/markdown',json=[item])
    assert stale.status_code == 409 and '其他窗口的新内容' not in stale.text

def test_catalog_refresh_only_reparses_changed_book(app, monkeypatch):
    from reader.backend import catalog as module, originals

    previous = app.state.catalog
    baseline = previous.signature()
    term_links = [list(c.get('terms', [])) for c in previous.claims]
    changed = previous.docs['b07'].path
    stamp = module.file_version
    monkeypatch.setattr(module, 'file_version', lambda path: stamp(path) + ('-new' if path == changed else ''))
    parsed = []
    parse = originals._documents
    def record(path, book):
        parsed.append(book['id'])
        return parse(path, book)
    monkeypatch.setattr(originals, '_documents', record)
    assert previous.signature() != baseline
    fresh = module.Catalog(previous.root, app.state.store.folder, previous=previous)
    assert parsed == ['b07']
    assert fresh.docs['b07'].blocks is not previous.docs['b07'].blocks
    assert fresh.docs['b02-1'].blocks is previous.docs['b02-1'].blocks
    assert fresh.docs['b02-1'].meta is not previous.docs['b02-1'].meta
    assert fresh.claims == previous.claims
    assert [c.get('terms', []) for c in fresh.claims] == term_links
    assert fresh.study == previous.study
    assert fresh.info()['docs'] == previous.info()['docs']
    assert fresh.signature() == fresh.revision


def test_preserved_draft_cannot_replace_answer_or_leak_private_text(client):
    body = {'doc':'ch04','text':'之前保存的答案','kind':'answer','slot':'reply-ch04-0','private':True}
    before = client.put('/api/notes/reply-ch04-0',json=body).json()
    data = client.put('/api/note-copies/reply-ch04-0',
                      json={**body,'text':'草稿','private':False,'deleted':True,'saveState':'failed'}).json()
    assert data['current'] == before
    copy = data['copy']
    assert copy['private'] and not copy['deleted'] and copy['text'] == '草稿'
    assert copy['id'] != before['id'] and copy['kind'] == 'note'
    assert 'slot' not in copy and 'saveState' not in copy

def test_concept_hits_distinguish_meanings_and_show_actual_definitions(client):
    def cards(term):
        return client.post('/api/search', json={'query':term,'scope':'concepts','hybrid':False,'limit':100}).json()['hits']
    hits = cards('资本')
    assert len({h['doc'] for h in hits}) == len(hits)
    assert {'资本作为购买力基金','资本/收入比与两大定律','金融资本与生产资本'} <= {h['title'] for h in hits}
    assert '支付手段' in next(h for h in hits if h['title']=='资本作为购买力基金')['text']
    results = cards('社会必要劳动时间')
    assert results[0]['doc'] == 't02-social-time'
    assert results[0]['title'] == '社会必要劳动时间'
    alias = next(h for h in results if h['kind']=='concept')
    assert alias['title'] == '商品二因素与价值'
    assert '社会必要劳动时间' in alias['text'] and '抽象劳动' in alias['text']
    assert cards('NATURAL VALUE')[0]['title'] == '自然价值'
