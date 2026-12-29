"""Exercise the desktop helper with QT_QPA_PLATFORM=offscreen and PySide6-Essentials."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch

os.environ['QT_QPA_PLATFORM'] = 'offscreen'

from PySide6.QtCore import QMimeData, QPoint, Qt, QUrl
from PySide6.QtGui import QContextMenuEvent, QDragEnterEvent, QDropEvent, QFont, QImage, QKeySequence
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QApplication, QMenu, QPushButton

root = Path(__file__).resolve().parents[1]
helper = root / 'native/CoBotPet.py'
spec = importlib.util.spec_from_file_location('CoBotPet', helper)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
folder = root / 'avatars/whale-girl'
pack = json.loads((folder / 'avatar.json').read_text(encoding='utf-8'))


def artwork(path):
    return 'data:image/' + path.split('.')[-1] + ';base64,' + base64.b64encode((folder / path).read_bytes()).decode()


setup = dict(type='setup', lang='zh', motion=True, options=dict(size=112, opacity=90, follow=True, wander=True),
             idle=artwork(pack['pet']['idle']), portrait=artwork(pack['portrait']['idle']),
             characters=[dict(id=pack['id'], name=pack['name']['zh'])], selected=pack['id'], x=100000, y=-100000)
for key in ('states', 'actions'):
    setup[key] = {name: artwork(path) for name, path in pack['pet'][key].items()}

# Simulate the private NDJSON pipe. EOF must close the helper independently of the UI.
result = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', str(helper)],
                        input=json.dumps(setup) + '\n', text=True, capture_output=True, timeout=10)
assert result.returncode == 0 and result.stdout.strip() == '{"type":"ready"}', result.stderr

events = []
emit = module.emit
module.emit = lambda kind, **fields: events.append(dict(type=kind, **fields)) or True
app = QApplication([])
app.setQuitOnLastWindowClosed(False)
pet = module.Pet()
pet.receive(dict(setup, theme='dark'))
QTest.qWait(200)
assert events == [dict(type='ready')] and pet.isVisible() and pet.movie.isValid()
assert pet.movie.frameCount() > 1 and not pet.movie.currentPixmap().isNull()
assert app.primaryScreen().availableGeometry().contains(pet.geometry())
pet.receive(dict(type='reset'))
assert events[-1] == dict(type='position', x=pet.x(), y=pet.y())

label = pet.label
assert label.isHidden() and label.textFormat() == Qt.PlainText
assert label.windowFlags() & Qt.WindowTransparentForInput and label.windowFlags() & Qt.WindowDoesNotAcceptFocus
assert label.testAttribute(Qt.WA_TransparentForMouseEvents) and label.testAttribute(Qt.WA_ShowWithoutActivating)
for key, expected in [('thinking', '正在思考'), ('check', '正在检查任务'), ('file', '正在读取文件'),
                      ('search', '正在搜索网页'), ('memory', '正在查找记忆'), ('connector', '正在查询消息')]:
    pet.receive(dict(type='status', mood='working', activity=key))
    assert label.isVisible() and label.text() == expected and not label.grab().isNull()
    assert label.y() > pet.geometry().bottom()
pet.receive(dict(type='status', activity='<b>private file</b>'))
assert label.isHidden()
pet.receive(dict(type='status', mood='speaking'))
assert label.text() == '正在回复你'
for theme in ('light', 'dark'):
    pet.receive(dict(type='theme', theme=theme))
    image = label.grab().toImage()
    scale = image.devicePixelRatio()
    assert (image.pixelColor(round(12 * scale), round(14 * scale)).lightness() < 128) == (theme == 'dark')

area = app.primaryScreen().availableGeometry()
for point in (area.bottomLeft(), area.bottomRight() - pet.rect().bottomRight()):
    pet.anchor = point
    pet.refit()
    assert label.isVisible() and area.contains(label.geometry()) and label.geometry().bottom() < pet.y()
pet.hide()
assert label.isHidden()
pet.restore()
assert label.isVisible()
pet.sleep()
assert label.isHidden()
pet.reset(False)
pet.receive(dict(type='status', mood='idle', action='success'))
assert label.text() == '任务已完成' and pet.success.interval() == 3000
pet.receive(dict(type='status', unread=False))
assert label.isVisible() and label.text() == '任务已完成'
pet.success.start(1)
QTest.qWait(40)
assert label.isHidden()
pet.receive(dict(type='status', mood='waiting', activity='success', action='success'))
assert label.text() == '等你确认' and not pet.success.isActive()
pet.receive(dict(type='status', mood='idle', action='success'))
pet.receive(dict(type='status', mood='working', activity='check'))
assert label.text() == '正在检查任务' and not pet.success.isActive() and pet.action != 'success'
pet.receive(dict(type='status', mood='working', action='delegated', bubble='新任务', unread=True))
assert pet.bubble.isVisible() and pet.unread and pet.action == 'delegated'
assert label.text() == '正在执行任务'
pet.receive(dict(type='status', activity='working', activeCount=3))
assert label.text() == '3 项任务进行中'
pet.receive(dict(type='status', activity='file'))
assert pet.bubble.isVisible() and pet.notice.text() == '新任务' and label.text() == '正在读取文件'
assert label.isVisible() and not pet.bubble.frameGeometry().intersects(label.geometry())
clear = dict(type='status', clearBubble=True)
preview = dict(type='status', hasPreview=True, unread=True, activeCount=2, bubble='有 2 个新 PR 等你评审，建议先看 #1451。')
task = dict(type='status', bubble='小测完成了任务', taskAlert=11, unread=True)
pet.receive(dict(task, overview='2 个任务进行中 · 1 个等你处理'))
assert pet.toolTip() == '2 个任务进行中 · 1 个等你处理'
assert pet.reply.text() == '查看任务' and pet.later.isHidden() and pet.dismiss.isVisible()
pet.receive(clear)
assert not pet.bubble.isVisible() and not pet.task_alert
pet.receive(dict(task, overview=''))
QTest.mouseClick(pet.notice, Qt.LeftButton)
assert events[-1] == dict(type='open', target='task', taskAlert=11)
assert not pet.bubble.isVisible() and not pet.task_alert and not pet.chat
pet.receive(dict(task, taskAlert=12, batch=True))
assert pet.reply.text() == '查看最新'
pet.reply.click()
assert events[-1] == dict(type='open', target='task', taskAlert=12)
pet.receive(task)
pet.receive(preview)
assert not pet.task_alert and pet.later.isVisible() and pet.reply.text() == '查看并回复'
for text in (preview['bubble'], '<b>会议</b> & 2<5', 'Review ArtifactsAccelerationBuilder.RetryInterruptedJobs before release.'):
    pet.receive(dict(preview, bubble=text))
    app.processEvents()
    assert pet.bubble.isVisible() and pet.notice.textFormat() == Qt.PlainText and pet.notice.text() == text
    layout = pet.notice.text_layout(pet.notice.width())
    assert layout.boundingRect().height() <= pet.notice.height()
    assert all(layout.lineAt(i).naturalTextWidth() <= pet.notice.width() for i in range(layout.lineCount()))
    pet.receive(clear)
    assert not pet.bubble.isVisible() and pet.unread and not pet.notice.text()
    assert label.isVisible() and label.text() == '正在读取文件'
    assert pet.toolTip().startswith('2 ')
pet.receive(preview)
pet.receive(dict(type='status', bubble='新任务'))
pet.receive(clear)
assert pet.bubble.isVisible() and pet.notice.text() == '新任务'
pet.later.click()
assert events[-1] == dict(type='snooze') and not pet.unread and not pet.bubble.isVisible()
pet.receive(dict(type='status', mood='idle'))
assert label.isHidden()
pet.sleep()
assert pet.asset == setup['states']['sleeping'] or pet.action
pet.wake()

mime = QMimeData()
mime.setUrls([QUrl('https://example.invalid/not-a-file')])
drag = QDragEnterEvent(QPoint(5, 5), Qt.CopyAction, mime, Qt.LeftButton, Qt.NoModifier)
app.sendEvent(pet, drag)
assert not drag.isAccepted()
mime.setUrls([QUrl.fromLocalFile(str(helper))])
drag = QDragEnterEvent(QPoint(5, 5), Qt.CopyAction, mime, Qt.LeftButton, Qt.NoModifier)
app.sendEvent(pet, drag)
assert drag.isAccepted()
drop = QDropEvent(QPoint(5, 5), Qt.CopyAction, mime, Qt.LeftButton, Qt.NoModifier)
app.sendEvent(pet, drop)
assert drop.isAccepted() and events[-2:] == [dict(type='panel', visible=True), dict(type='drop', paths=[str(helper)])]
chat = pet.chat
assert [chat.tabs.tabText(i) for i in range(chat.tabs.count())] == ['对话', '任务']
assert chat.tabs.widget(1).findChildren(QPushButton) == [chat.task_cancel]
files = [dict(token='@repo/native/CoBotPet.py', workspace='repo', path='native/CoBotPet.py')]
pet.receive(dict(type='result', op='drop', ok=True, files=files))
assert chat.entry.toPlainText().strip() == files[0]['token'] and not chat.send.isEnabled()
view = dict(type='view', enabled=True, running=True, draft='思考中',
            messages=[dict(id='one', role='user', text='<img src="ignored">')],
            tasks=[dict(id='task', title='Fix', status='running', active=True,
                        projects=[dict(workspace='repo', title='Task', status='running')])])
pet.receive(view)
assert chat.send.isEnabled() and '<img src=' in chat.history.toPlainText()
pet.receive(dict(view, draft='完成'))
assert chat.history.toPlainText().endswith('完成')
raw = '## 原样保留\n**用户输入**\n\n`hello`'
reply = ('## 已核实的发现\n\n\n### 1. `memory.search`\n\n'
         '**重点** 和 *说明*\n下一行\n\n- 甲\n- 乙\n\n1. 一\n2. 二\n\n'
         '[文档](https://example.invalid) ![示意图](file:///example.png)\n'
         '<img src="https://example.invalid/photo.jpg">\n\n'
         '```python\nif True:\n    print("**raw**")\n```')
rich = dict(view, messages=[dict(id='a', role='user', text=raw), dict(id='b', role='assistant', text=reply)],
            draft='\n'.join(['more'] * 30))
pet.receive(rich)
app.processEvents()
history = chat.history
text = history.toPlainText()
assert raw in text and '已核实的发现\n1. memory.search\n重点 和 说明\n下一行' in text
assert '• 甲\n• 乙\n1. 一\n2. 二' in text and 'if True:\n    print("**raw**")\n' in text
assert '文档 示意图' in text and 'file:///' not in text and '<img src="https://example.invalid/photo.jpg">' in text
doc = history.document()
assert doc.find('已核实的发现').blockFormat().headingLevel() == 2
assert doc.find('重点').charFormat().fontWeight() >= QFont.Bold and doc.find('说明').charFormat().fontItalic()
assert doc.find('memory.search').charFormat().fontFixedPitch() and doc.find('print').charFormat().fontFixedPitch()
formats = [f.toCharFormat() for f in doc.allFormats() if f.isCharFormat()]
assert not any(f.isImageFormat() or f.isAnchor() or f.anchorHref() for f in formats)
bar = history.verticalScrollBar()
assert bar.value() == bar.maximum() > 0
history.setTextCursor(doc.find('memory.search'))
bar.setValue(0)
pet.receive(dict(rich, draft='**完成**\n' + rich['draft']))
app.processEvents()
assert history.textCursor().selectedText() == 'memory.search' and bar.value() == 0
assert 'CoBot\n完成\nmore' in history.toPlainText()
pet.receive(dict(rich, draft='结果 &#x202e; 已就绪'))
assert '\u202e' not in history.toPlainText()
# Model replies and notifications need an explicit opt-in from the host.
# Keep user text, reminders, streaming output and non-web targets inert.
target = 'https://docs.example.invalid/guide?step=2#results'
sources = dict(view, messages=[
    dict(id='a', role='user', text='[用户](https://user.example.invalid)', links=True),
    dict(id='b', role='notification', text='[提醒](https://reminder.example.invalid)'),
    dict(id='c', role='assistant', text='现在可看 [复测结果](' + target + ')。', links=True),
    dict(id='d', role='notification', links=True,
         text='[DOC-58](http://wiki.example.invalid/58)\n\n[本地](file:///tmp/example) [操作](dsh:open) '
              '[相对](../other) [带凭据](https://name:pass@docs.example.invalid) '
              '![外部图片](https://img.example.invalid/1.png)'),
], draft='[草稿](https://draft.example.invalid)')
with patch.object(module, 'QDesktopServices') as services:
    pet.receive(sources)
    app.processEvents()
    assert '[用户](https://user.example.invalid)' in history.toPlainText()
    assert not history.openLinks() and not history.openExternalLinks()
    assert doc.find('复测结果').charFormat().anchorHref() == target
    assert doc.find('DOC-58').charFormat().anchorHref() == 'http://wiki.example.invalid/58'
    history.setTextCursor(doc.find('复测结果'))
    for theme in ('light', 'dark'):
        pet.receive(dict(type='theme', theme=theme))
        color = doc.find('复测结果').charFormat().foreground().color()
        assert (color.lightness() > 128) == (theme == 'dark')
        assert history.textCursor().selectedText() == '复测结果'
    for link_text in ('用户', '提醒', '本地', '操作', '相对', '带凭据', '外部图片', '草稿'):
        span = doc.find(link_text)
        assert not span.isNull() and not span.charFormat().isAnchor() and not span.charFormat().isImageFormat()
    for bad in ('file:///tmp/example', 'dsh:open', 'https://name:pass@docs.example.invalid/',
                'https://docs.example.invalid/%5BREDACTED%5D', 'https://docs.example.invalid/%0d'):
        history.anchorClicked.emit(QUrl(bad))
    services.openUrl.assert_not_called()
    cursor = doc.find('复测结果')
    cursor.setPosition(cursor.selectionStart() + 1)
    history.setTextCursor(cursor)
    history.ensureCursorVisible()
    QTest.mouseClick(history.viewport(), Qt.LeftButton, Qt.NoModifier, history.cursorRect().center())
    services.openUrl.assert_called_once_with(QUrl(target))
    assert '复测结果' in history.toPlainText()
pet.receive(view)
chat.entry.insertPlainText('检查')
QTest.keyClick(chat.entry, Qt.Key_Return)
assert events[-1] == dict(type='send', text=files[0]['token'] + ' 检查', files=files), events[-1]
assert not chat.send.isEnabled() and chat.entry.isReadOnly()
pet.receive(dict(type='result', op='send', ok=False))
assert chat.send.isEnabled() and chat.note.text()
chat.send.click()
pet.receive(dict(type='result', op='send', ok=True))
assert not chat.entry.toPlainText() and not chat.files

# The offscreen platform owns a private clipboard. Exercise Qt's actual paste shortcut.
clipboard = app.clipboard()
paste = QKeySequence(QKeySequence.Paste)
clipboard.setText('检查')
QTest.keySequence(chat.entry, paste)
assert chat.entry.toPlainText() == '检查' and not chat.images
image = QImage(16, 12, QImage.Format_RGB32)
image.fill(Qt.red)
clipboard.setImage(image)
QTest.keySequence(chat.entry, paste)
assert chat.entry.toPlainText() == '检查' and len(chat.images) == chat.previews.count() == 1
thumbnail = chat.previews.itemAt(0).widget()
assert not thumbnail.icon().isNull() and thumbnail.toolTip() == '移除图片'
thumbnail.click()
assert not chat.images and not chat.previews.count() and chat.send.isEnabled()
chat.entry.clear()
assert not chat.send.isEnabled()
QTest.keySequence(chat.entry, paste)
assert chat.send.isEnabled()
QTest.keyClick(chat.entry, Qt.Key_Return)
sent = events[-1]
assert sent == dict(type='send', files=[], text='', images=sent['images']) and len(sent['images']) == 1
png, fmt = module.art(sent['images'][0])
assert fmt == b'png' and QImage.fromData(png).pixelColor(0, 0) == Qt.red
assert chat.entry.isReadOnly() and not chat.previews.itemAt(0).widget().isEnabled()
QTest.keySequence(chat.entry, paste)
assert len(chat.images) == 1
pet.receive(dict(type='result', op='send', ok=False, error='model_image_unsupported'))
assert chat.images and chat.send.isEnabled() and '不支持图片' in chat.note.text()
chat.entry.insertPlainText('是什么颜色？')
chat.send.click()
assert events[-1] == dict(sent, text='是什么颜色？')
pet.receive(dict(type='result', op='send', ok=True))
assert not chat.images and not chat.entry.toPlainText() and not chat.send.isEnabled()
pet.receive(dict(view, messages=[dict(role='user', id='pasted', text='', imageCount=1)]))
assert '[图片 × 1]' in history.toPlainText()

# Raw image MIME without application/x-qt-image, including failed and oversized pastes.
def paste_png(data):
    mime = QMimeData()
    mime.setData('image/png', data)
    mime.setText('fallback')
    clipboard.setMimeData(mime)
    QTest.keySequence(chat.entry, paste)


paste_png(b'invalid')
assert '无法读取' in chat.note.text() and not chat.send.isEnabled()
paste_png(png)
paste_png(bytes(8 * 1024 * 1024))
assert '8 MiB' in chat.note.text() and len(chat.images) == 1
for _ in range(4):
    paste_png(png)
assert len(chat.images) == chat.previews.count() == 4 and '最多 4 张' in chat.note.text()
assert not chat.entry.toPlainText()
clipboard.clear()
pet.toggle()
assert not chat.images and not chat.previews.count()
pet.show_chat()
pet.receive(view)
assert not chat.send.isEnabled()
with patch('builtins.print') as output:
    assert not emit('send', text='a' * (256 * 1024))
    assert emit('send', text='', images=['data:image/png;base64,' + 'a' * (300 * 1024)])
    output.assert_called_once()

chat.stop.click()
assert events[-1] == dict(type='cancel')
pet.receive(dict(type='result', op='cancel', ok=True))
pet.show_chat(1)
details, choice, cancel = chat.task_details, chat.task_choice, chat.task_cancel
assert 'repo · Task  执行中' in details.toPlainText() and choice.currentData() == 'task' and cancel.isEnabled()
cancel.click()
assert cancel.text() == '确认取消' and events[-1]['type'] != 'cancelTask'
pet.show_chat(0)
chat.entry.insertPlainText('检查文档')
pet.show_chat(1)
assert cancel.text() == '取消任务'
cancel.click()
cancel.click()
assert events[-1] == dict(type='cancelTask', id='task') and not cancel.isEnabled()
pet.receive(dict(type='result', op='cancelTask', ok=True))
pet.receive(dict(view, tasks=[dict(id='task', title='Fix', status='cancelled', active=False, projects=[])]))
assert '已取消' in details.toPlainText() and choice.isHidden() and cancel.isHidden()
pet.receive(dict(view, tasks=[]))
assert details.toPlainText() == '暂无任务' and choice.isHidden() and cancel.isHidden()
pet.show_chat()


def choose(select):
    # Build real Qt menus. Only replace the blocking wait for a click.
    class Menu(QMenu):
        def exec(self, point):
            return select(self)

    with patch.object(module, 'QMenu', Menu):
        pet.contextMenuEvent(QContextMenuEvent(QContextMenuEvent.Mouse, QPoint(), QPoint()))


def progress(menu):
    actions = [a for a in menu.actions() if not a.isSeparator()]
    assert [a.text() for a in actions] == [
        '快速对话', '任务进度', '打开 CoBot', '记忆库', '小助手设置', '切换角色', '外观与互动', '位置', '隐藏 30 分钟', '关闭桌宠']
    menus = [menu] + [a.menu() for a in actions if a.menu()]
    assert len(menus) == 4
    assert [a.text() for a in menus[-1].actions()] == ['固定位置', '重置位置']
    for dark in (True, False):
        if not dark:
            pet.receive(dict(type='theme', theme='light'))
        for field in (chat.entry, chat.history, chat.task_details):
            p = field.palette()
            assert (p.base().color().lightness() < p.text().color().lightness()) == dark
        for item in menus:
            item.ensurePolished()
            p = item.palette()
            assert (p.window().color().lightness() < p.windowText().color().lightness()) == dark
            assert (p.highlight().color().lightness() < p.highlightedText().color().lightness()) == dark
    return actions[1]


def quick_chat(menu):
    assert menu.styleSheet()
    pet.receive(dict(type='theme'))
    assert not menu.styleSheet()
    return menu.actions()[0]


choose(progress)
assert chat.tabs.currentIndex() == 1
choose(quick_chat)
assert chat.tabs.currentIndex() == 0 and chat.entry.toPlainText() == '检查文档'
pet.toggle()
pet.receive(view)
assert events[-1] == dict(type='panel', visible=False) and not chat.entry.toPlainText() and not chat.history.toPlainText()
pet.receive(dict(type='status', mood='working', activity='search'))
pet.receive(dict(setup, lang='en', motion=False, options=dict(size=96, locked=True, clickThrough=True)))
assert pet.windowFlags() & Qt.WindowTransparentForInput and not pet.movie and pet.width() == 96
assert pet.bubble.windowFlags() & Qt.WindowTransparentForInput and pet.reply.isHidden()
assert label.isVisible() and label.text() == 'Searching the web' and area.contains(label.geometry())
pet.receive(preview)
assert label.isVisible() and pet.bubble.isVisible() and not pet.bubble.frameGeometry().intersects(label.geometry())
pet.receive(clear)
pet.receive(dict(type='status', mood='idle', action='success'))
assert label.isVisible() and label.text() == 'Task complete'
pet.receive(dict(type='status', action='error'))
assert label.isHidden()
pet.receive(preview)
assert pet.bubble.isVisible()
pet.receive(clear)
assert not pet.bubble.isVisible() and pet.unread
pet.receive(dict(setup, lang='en'))
assert not pet.windowFlags() & Qt.WindowTransparentForInput and pet.isVisible()
pet.show_chat()
assert [pet.chat.tabs.tabText(i) for i in range(pet.chat.tabs.count())] == ['Chat', 'Tasks']
pet.receive(dict(view, tasks=[]))
assert pet.chat.task_details.toPlainText() == 'No recent tasks'
pet.open_main('library')
assert events[-1] == dict(type='open', target='library')
pet.receive(dict(type='status', mood='waiting'))
assert label.isVisible() and label.text() == 'Waiting for approval'
pet.close()
QTest.qWait(50)
assert label.isHidden()
print('Qt desktop pet smoke passed')
