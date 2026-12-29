"""Windows/Linux Qt companion. Only the owning DSH plugin reads workspaces."""
import base64
import json
import math
import os
import re
import sys
from threading import Thread
from urllib.parse import unquote

from PySide6.QtCore import QBuffer, QEvent, QIODevice, QPoint, QPointF, QRectF, QSize, Qt, QTimer, QUrl, Signal, Slot
from PySide6.QtGui import (QColor, QCursor, QDesktopServices, QFont, QFontDatabase, QIcon, QImage, QImageReader, QMovie, QPainter,
                           QPalette, QPen, QPixmap, QTextBlockFormat, QTextCharFormat, QTextCursor, QTextDocument,
                           QTextFormat, QTextLayout, QTextListFormat, QTextOption)
from PySide6.QtSvg import QSvgRenderer
from PySide6.QtWidgets import (QApplication, QComboBox, QDialog, QHBoxLayout, QLabel,
                               QMenu, QPlainTextEdit, QPushButton, QTabWidget, QTextBrowser, QToolButton, QVBoxLayout, QWidget)

TOOL = Qt.Tool | Qt.WindowStaysOnTopHint
FLOAT = TOOL | Qt.FramelessWindowHint | Qt.WindowDoesNotAcceptFocus
STATES = dict(active='进行中', running='执行中', complete='已完成', ended='已结束',
              failed='失败', waiting='待确认', queued='排队中', cancelled='已取消',
              creating='创建中', stopping='停止中', stopped='已停止', blocked='受阻',
              paused='已暂停', unsent='未发送', resume_required='待恢复', uncertain='待核实')
IMAGE_TYPES = ('image/png', 'image/jpeg', 'image/webp', 'image/gif')
CHAT_ERRORS = {
    'file_unavailable': ('请检查工作区文件权限', 'Check workspace file access'),
    'image_limit': ('最多 4 张图片，共 8 MiB，每张不超过 6400 万像素',
                    'Up to 4 images, 8 MiB total, 64 MP each'),
    'image_invalid': ('无法读取图片', 'Cannot read this image'),
    'image_unavailable': ('暂时无法处理图片', 'Images are unavailable'),
    'model_image_unsupported': ('当前模型不支持图片', 'This model does not accept images'),
}


def emit(kind, **fields):
    data = json.dumps(dict(type=kind, **fields), ensure_ascii=False, separators=(',', ':'))
    limit = 256 * 1024
    if kind == 'send' and fields.get('images'):
        limit = min(11 * 1024 * 1024, limit + sum(map(len, fields['images'])))
    if len(data.encode('utf-8')) > limit:
        return False
    print(data, flush=True)
    return True


def art(uri):
    mime, payload = uri.split(',', 1)
    fmt = {'data:image/png;base64': b'png', 'data:image/webp;base64': b'webp'}[mime]
    return base64.b64decode(payload, validate=True), fmt


def button(layout, title, action):
    widget = QPushButton(title)
    widget.setAutoDefault(False)
    widget.clicked.connect(action)
    layout.addWidget(widget)
    return widget


def plain(layout, widget_type=QLabel):
    widget = widget_type()
    widget.setTextFormat(Qt.PlainText)
    widget.setWordWrap(True)
    layout.addWidget(widget)
    return widget


class BubbleLabel(QLabel):
    # QLabel's word wrapping clips identifiers that exceed the bubble width.
    # Shape the original plain text so even a long word fits without markup.
    def text_layout(self, width):
        layout = QTextLayout(self.text(), self.font())
        options = QTextOption()
        options.setWrapMode(QTextOption.WrapAtWordBoundaryOrAnywhere)
        layout.setTextOption(options)
        layout.beginLayout()
        y = 0
        while (line := layout.createLine()).isValid():
            line.setLineWidth(width)
            line.setPosition(QPointF(0, y))
            y += line.height()
        layout.endLayout()
        return layout

    def heightForWidth(self, width):
        return math.ceil(self.text_layout(width).boundingRect().height())

    def paintEvent(self, event):
        painter = QPainter(self)
        painter.setPen(self.palette().windowText().color())
        self.text_layout(self.width()).draw(painter, QPointF())


def timer(parent, handler, once=True):
    result = QTimer(parent)
    result.setSingleShot(once)
    result.timeout.connect(handler)
    return result


def fit(point, size, area):
    x = max(area.left(), min(area.right() + 1 - size.width(), point.x()))
    y = max(area.top(), min(area.bottom() + 1 - size.height(), point.y()))
    return QPoint(x, y)


# Only these local strings and icons can appear on the desktop. The host sends a key.
ACTIVITIES = {
    'thinking': ('正在思考', 'Thinking',
                 '<path d="M10.2 3.4c.8 5 2.1 6.5 7.2 7.4-5.1.9-6.4 2.4-7.2 7.5-.9-5.1-2.3-6.6-7.4-7.5 5.1-.9 6.5-2.4 7.4-7.4Z"/>'
                 '<path d="M18.5 1.6v5.2m-2.6-2.6h5.2M18 15.4v5.4m-2.7-2.7h5.4"/>'),
    'check': ('正在检查任务', 'Checking tasks',
              '<rect x="4.5" y="4.3" width="15" height="17" rx="3.1"/>'
              '<rect x="8.5" y="2.2" width="7" height="4.3" rx="1.5" fill="{bg}"/><path d="m8.5 13.3 2.3 2.4 4.9-5.2"/>'),
    'file': ('正在读取文件', 'Reading a file',
             '<path d="M12.7 2.6H6.6a2 2 0 0 0-2 2v14.8a2 2 0 0 0 2 2h10.8a2 2 0 0 0 2-2V9.3Zm0 0v4.7a2 2 0 0 0 2 2h4.7M8.5 13h7M8.5 16.7h5.3"/>'),
    'search': ('正在搜索网页', 'Searching the web', '<circle cx="10.5" cy="10.4" r="7.1"/><path d="m16 16 5 5"/>'),
    'writing': ('正在回复你', 'Replying',
                '<path d="M12.2 4H6.5A3.5 3.5 0 0 0 3 7.5v10A3.5 3.5 0 0 0 6.5 21h10a3.5 3.5 0 0 0 3.5-3.5v-5'
                'M16.9 3.6a2.6 2.6 0 0 1 3.7 3.7l-8.2 8.1-4.7 1.1 1.1-4.7ZM15 5.5l3.7 3.7"/>'),
    'waiting': ('等你确认', 'Waiting for approval', '<circle cx="12" cy="12" r="9.1"/><path d="M12 6.8v5.5l3.6 2.4"/>'),
    'success': ('任务已完成', 'Task complete', '<circle cx="12" cy="12" r="9.1"/><path d="m7.8 12.2 2.7 2.9 5.8-6.2"/>'),
    'working': ('正在执行任务', 'Working', '<circle cx="12" cy="12" r="9.1"/><path d="m10 8 6 4-6 4Z"/>'),
    'memory': ('正在查找记忆', 'Searching memory', '<path d="M12 6Q7 2 2 5v15q5-3 10 1 5-4 10-1V5Q17 2 12 6v15"/>'),
    'connector': ('正在查询消息', 'Checking messages',
                  '<path d="M6 4h12q3 0 3 3v8q0 3-3 3H8l-5 3V7q0-3 3-3ZM7 9h10M7 13h6"/>'),
}


class ActivityLabel(QLabel):
    def __init__(self, pet):
        super().__init__(pet, FLOAT | Qt.WindowTransparentForInput | Qt.NoDropShadowWindowHint)
        self.setAttribute(Qt.WA_TranslucentBackground)
        self.setAttribute(Qt.WA_ShowWithoutActivating)
        self.setAttribute(Qt.WA_TransparentForMouseEvents)
        self.setTextFormat(Qt.PlainText)
        font = self.font()
        font.setPixelSize(12)
        font.setWeight(QFont.DemiBold)
        font.setLetterSpacing(QFont.AbsoluteSpacing, 0.12)
        self.setFont(font)
        self.theme = self.key = None

    def present(self, key):
        pet = self.parentWidget()
        if not pet.isVisible() or pet.sleeping or key not in ACTIVITIES:
            self.hide()
            return
        text = pet.t(*ACTIVITIES[key][:2])
        if key == 'working' and pet.active_count > 1:
            text = pet.t(f'{pet.active_count} 项任务进行中', f'{pet.active_count} active tasks')
        if self.text() != text:
            self.key = key
            self.setText(text)
            # 26 px capsule plus transparent margins for the shadow.
            self.setFixedSize(self.fontMetrics().horizontalAdvance(text) + 53, 32)
        body = pet.geometry()
        area = pet.area(body.center())
        rect = self.rect()
        rect.moveCenter(body.center())
        rect.moveLeft(fit(rect.topLeft(), rect.size(), area).x())
        for below in (True, False):
            rect.moveTop(body.bottom() + 1 if below else body.top() - rect.height())
            bubble = pet.bubble.frameGeometry()
            if pet.bubble.isVisible() and rect.intersects(bubble):
                rect.moveTop(bubble.bottom() + 1 if below else bubble.top() - rect.height())
            if area.contains(rect):
                self.move(rect.topLeft())
                self.show()
                return
        self.hide()

    def paintEvent(self, event):
        dark = self.theme == 'dark' if self.theme else self.palette().window().color().lightness() < 128
        # Colors use Qt's #AARRGGBB convention.
        if self.key == 'waiting':
            bg, edge, ink, icon = (('#ed292337', '#8affc583', '#ffeac3', '#ffcc71') if dark else
                                   ('#f7fff7e8', '#ffecbf', '#754304', '#c0720d'))
        else:
            bg, edge, ink, icon = (('#d60f1a39', '#57d5efff', '#f5f9ff', '#93d3ff') if dark else
                                   ('#eafdfeff', '#dfffffff', '#182f51', '#2460cd'))
            if self.key == 'success':
                icon = '#65efbf' if dark else '#078264'
        painter = QPainter(self)
        painter.setRenderHint(QPainter.Antialiasing)
        box = QRectF(6.5, 1.5, self.width() - 13, 25)
        painter.setPen(Qt.NoPen)
        for inset, alpha in ((3, 5), (2, 7), (1, 12)):
            painter.setBrush(QColor(25, 47, 89, alpha))
            painter.drawRoundedRect(box.adjusted(-inset, 1, inset, 2 + inset), 13 + inset, 13 + inset)
        painter.setPen(QPen(QColor(edge), 1))
        painter.setBrush(QColor(bg))
        painter.drawRoundedRect(box, 12.5, 12.5)
        svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="{icon}" '
               'stroke-linecap="round" stroke-linejoin="round" stroke-width="2.05">'
               + ACTIVITIES[self.key][2].format(bg=QColor(bg).name()) + '</svg>')
        QSvgRenderer(svg.encode()).render(painter, QRectF(16, 7, 14, 14))
        painter.setPen(QColor(ink))
        painter.drawText(box.adjusted(28.5, 0, -10, 0), Qt.AlignLeft | Qt.AlignVCenter, self.text())


class FileDrop:
    @staticmethod
    def local_files(event):
        urls = event.mimeData().urls()
        if 0 < len(urls) <= 20 and all(url.isLocalFile() and not url.host() for url in urls):
            return [os.path.normpath(url.toLocalFile()) for url in urls]
        return []

    def dragEnterEvent(self, event):
        if self.local_files(event):
            event.setDropAction(Qt.CopyAction)
            event.accept()

    def dropEvent(self, event):
        paths = self.local_files(event)
        if paths:
            self.attach(paths)
            event.setDropAction(Qt.CopyAction)
            event.accept()


class Composer(QPlainTextEdit):
    submit = Signal()
    paste_image = Signal(object)

    @staticmethod
    def has_image(source):
        return source.hasImage() or any(source.hasFormat(mime) for mime in IMAGE_TYPES)

    def canInsertFromMimeData(self, source):
        return self.has_image(source) or super().canInsertFromMimeData(source)

    def insertFromMimeData(self, source):
        if self.has_image(source):
            if not self.isReadOnly():
                self.paste_image.emit(source)
        else:
            super().insertFromMimeData(source)

    def keyPressEvent(self, event):
        if event.key() in (Qt.Key_Return, Qt.Key_Enter) and not event.modifiers():
            self.submit.emit()
        else:
            super().keyPressEvent(event)


class Reply(QTextDocument):
    """Parse Markdown offscreen. Never load local files, remote content or embedded images."""
    # Numeric character references can reintroduce controls removed on the pipe.
    controls = re.compile(r'[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]')

    def loadResource(self, kind, url):
        return None

    @staticmethod
    def source(href):
        url = QUrl(href, QUrl.StrictMode)
        if not url.isValid() or url.scheme() not in ('https', 'http') or not url.host() or url.userInfo():
            return None
        decoded = unquote(href)
        if Reply.controls.search(decoded) or re.search(r'[\n\t\\]|\[REDACTED\]|…$', decoded):
            return None
        return url

    def append_to(self, cursor, text, link_color=None):
        self.setLayoutEnabled(False)
        # Chat uses literal line breaks. Remove the added hard-break spaces
        # from code blocks, where Markdown treats them as part of the line.
        self.setMarkdown(text.replace('\n', '  \n'), QTextDocument.MarkdownNoHTML)
        mono = QFontDatabase.systemFont(QFontDatabase.FixedFont).family()
        block = self.begin()
        while block.isValid():
            heading = block.blockFormat().headingLevel()
            code = block.blockFormat().hasProperty(QTextFormat.BlockCodeLanguage)
            items = block.textList()
            layout = QTextBlockFormat()
            layout.setHeadingLevel(heading)
            layout.setTopMargin(0 if code else 2 if items else 4 if block == self.begin() else 8)
            if items:
                layout.setLeftMargin(min(5, items.format().indent()) * 16)
                layout.setTextIndent(-14)
            cursor.insertBlock(layout, QTextCharFormat())
            if items:
                marker = items.itemText(block) if items.format().style() == QTextListFormat.ListDecimal else '•'
                cursor.insertText(marker + ' ')
            # Reconstruct local styles. Only completed replies can contain
            # web links. Never transfer images or document objects.
            it = block.begin()
            while not it.atEnd():
                part = it.fragment()
                src = part.charFormat()
                value = src.stringProperty(QTextFormat.ImageAltText) if src.isImageFormat() else part.text()
                style = QTextCharFormat()
                style.setFontWeight(QFont.Bold if heading else src.fontWeight())
                style.setFontItalic(src.fontItalic())
                if heading in (1, 2):
                    style.setProperty(QTextFormat.FontSizeAdjustment, 1)
                if code or src.fontFixedPitch():
                    style.setFontFamilies([mono])
                    style.setFontFixedPitch(True)
                    style.setBackground(QColor(128, 128, 128, 34))
                if code:
                    value = value.removesuffix('  ')
                elif link_color is not None and src.isAnchor() and not src.isImageFormat():
                    url = self.source(src.anchorHref())
                    if url:
                        href = url.toString(QUrl.FullyEncoded)
                        style.setAnchor(True)
                        style.setAnchorHref(href)
                        style.setToolTip(href)
                        style.setForeground(link_color)
                        style.setFontUnderline(True)
                cursor.insertText(self.controls.sub('', value), style)
                it += 1
            block = block.next()


class Transcript(QTextBrowser):
    def __init__(self):
        super().__init__()
        self.setReadOnly(True)
        self.setUndoRedoEnabled(False)
        self.setAcceptDrops(False)
        self.setAcceptRichText(False)
        self.setOpenLinks(False)
        self.setOpenExternalLinks(False)
        self.setTextInteractionFlags(Qt.TextBrowserInteraction | Qt.TextSelectableByKeyboard)
        self.anchorClicked.connect(self.open_source)
        self.draft_start = 0

    def loadResource(self, kind, url):
        return None

    def open_source(self, target):
        url = Reply.source(target.toString(QUrl.FullyEncoded))
        if url:
            QDesktopServices.openUrl(url)

    def link_color(self):
        # Some Qt platforms keep pure blue even on a dark background.
        return QColor('#86bbff' if self.palette().base().color().lightness() < 128 else '#165fbc')

    def changeEvent(self, event):
        super().changeEvent(event)
        if event.type() != QEvent.PaletteChange:
            return
        # Recolor existing links without rewriting the transcript or selection.
        cursor = QTextCursor(self.document())
        style = QTextCharFormat()
        style.setForeground(self.link_color())
        block = self.document().begin()
        while block.isValid():
            it = block.begin()
            while not it.atEnd():
                part = it.fragment()
                it += 1
                if part.charFormat().isAnchor():
                    cursor.setPosition(part.position())
                    cursor.setPosition(part.position() + part.length(), QTextCursor.KeepAnchor)
                    cursor.mergeCharFormat(style)
            block = block.next()

    def show_messages(self, data, previous, pet):
        t = pet.t
        bar = self.verticalScrollBar()
        old = bar.value()
        follow = old >= bar.maximum() - 1
        cursor = QTextCursor(self.document())
        cursor.beginEditBlock()

        def message(user, text, links=False):
            label = QTextBlockFormat()
            if cursor.position():
                label.setTopMargin(12)
                cursor.insertBlock(label, QTextCharFormat())
            else:
                cursor.setBlockFormat(label)
            sender = QTextCharFormat()
            sender.setFontWeight(QFont.DemiBold)
            cursor.insertText(t('我', 'You') if user else pet.name, sender)
            if user:
                cursor.insertBlock(QTextBlockFormat(), QTextCharFormat())
                cursor.insertText(text)
            else:
                Reply().append_to(cursor, text, self.link_color() if links else None)

        # Streaming only replaces the live tail. Leave completed messages
        # and any selection the user is copying in place.
        same = previous.get('messages') == data['messages']
        cursor.setPosition(self.draft_start if same else 0)
        cursor.movePosition(QTextCursor.End, QTextCursor.KeepAnchor)
        cursor.removeSelectedText()
        if not same:
            for item in data['messages']:
                text = item['text']
                if item['role'] == 'user' and (count := item.get('imageCount')):
                    caption = t(f'[图片 × {count}]', f'[Images × {count}]')
                    text = text + '\n' + caption if text else caption
                message(item['role'] == 'user', text,
                        item.get('links') is True and item['role'] in ('assistant', 'notification'))
            self.draft_start = cursor.position()
        if data['running']:
            message(False, data['draft'] or t('思考中…', 'Thinking…'))
        elif not data['messages']:
            cursor.insertText(t('可以帮你做什么？', 'How can I help?'), QTextCharFormat())
        cursor.endEditBlock()
        bar.setValue(bar.maximum() if follow else old)


class Chat(FileDrop, QDialog):
    def __init__(self, pet):
        super().__init__(pet, TOOL)
        self.pet = pet
        self.t = t = pet.t
        self.files = []
        self.images = []
        self.view = {}
        self.pending = self.confirm = None
        self.setAcceptDrops(True)
        self.setMinimumSize(350, 360)
        self.resize(390, 460)
        layout = QVBoxLayout(self)
        self.tabs = QTabWidget()
        layout.addWidget(self.tabs)
        chat_page, task_page = QWidget(), QWidget()
        self.tabs.addTab(chat_page, t('对话', 'Chat'))
        self.tabs.addTab(task_page, t('任务', 'Tasks'))
        chat = QVBoxLayout(chat_page)
        self.history = Transcript()
        chat.addWidget(self.history)
        self.previews = QHBoxLayout()
        self.previews.setAlignment(Qt.AlignLeft)
        chat.addLayout(self.previews)
        self.entry = Composer()
        self.entry.setAcceptDrops(False)
        self.entry.setPlaceholderText(t('发消息、粘贴图片或拖入工作区文件', 'Message, paste an image or drop a workspace file'))
        self.entry.setMaximumHeight(76)
        self.entry.textChanged.connect(self.controls)
        self.entry.submit.connect(self.submit)
        self.entry.paste_image.connect(self.add_image)
        chat.addWidget(self.entry)
        row = QHBoxLayout()
        chat.addLayout(row)
        row.addStretch()
        self.stop = button(row, t('停止', 'Stop'), lambda: self.request('cancel'))
        self.send = button(row, t('发送', 'Send'), self.submit)
        tasks = QVBoxLayout(task_page)
        self.task_details = QPlainTextEdit()
        self.task_details.setReadOnly(True)
        self.task_details.setAcceptDrops(False)
        tasks.addWidget(self.task_details)
        row = QHBoxLayout()
        tasks.addLayout(row)
        self.task_choice = QComboBox()
        self.task_choice.setAccessibleName(t('进行中的任务', 'Active tasks'))
        self.task_choice.setSizeAdjustPolicy(QComboBox.AdjustToMinimumContentsLengthWithIcon)
        row.addWidget(self.task_choice, 1)
        self.task_cancel = button(row, '', self.cancel_task)
        self.task_choice.currentIndexChanged.connect(self.disarm)
        self.tabs.currentChanged.connect(self.disarm)
        footer = QHBoxLayout()
        layout.addLayout(footer)
        self.note = plain(footer)
        footer.addStretch()
        button(footer, t('打开 CoBot', 'Open CoBot'), lambda: pet.open_main('cobot'))
        self.controls()

    def hideEvent(self, event):
        # Only subscribe while visible. No stale transcript after dismissal.
        emit('panel', visible=False)
        self.clear()
        super().hideEvent(event)

    def clear(self):
        self.view = {}
        self.files = []
        self.pending = None
        self.note.clear()
        self.history.clear()
        self.clear_images()
        self.entry.clear()
        self.task_details.clear()
        self.task_choice.clear()
        self.controls()

    def disarm(self):
        self.confirm = None
        self.controls()

    def controls(self):
        ready = bool(self.view.get('enabled')) and not self.pending
        self.entry.setReadOnly(self.pending == 'send' or not self.view.get('enabled'))
        self.stop.setVisible(bool(self.view.get('running')))
        self.stop.setEnabled(ready)
        self.send.setEnabled(ready and bool(self.images or self.entry.toPlainText().strip()))
        for i in range(self.previews.count()):
            self.previews.itemAt(i).widget().setEnabled(not self.entry.isReadOnly())
        active = self.task_choice.count() > 0
        self.task_choice.setVisible(active)
        self.task_cancel.setVisible(active)
        self.task_cancel.setEnabled(ready and active)
        self.task_cancel.setText(self.t('确认取消', 'Confirm') if self.confirm else self.t('取消任务', 'Cancel task'))

    def cancel_task(self):
        target = self.task_choice.currentData()
        if target and self.confirm == target:
            self.confirm = None
            self.request('cancelTask', id=target)
        else:
            self.confirm = target
            self.controls()

    def attach(self, paths):
        self.tabs.setCurrentIndex(0)
        self.request('drop', paths=paths)

    def warn(self, code):
        self.note.setText(self.t(*CHAT_ERRORS.get(code, ('操作未完成，请重试', 'Could not complete. Try again.'))))

    def add_image(self, source):
        if len(self.images) >= 4:
            return self.warn('image_limit')
        remaining = 8 * 1024 * 1024 - sum(size for size, _ in self.images)
        buf = QBuffer()
        # Some clipboards offer only encoded bytes. Never resolve HTML or file URLs.
        mime = next((m for m in IMAGE_TYPES if source.hasFormat(m)), None)
        if mime:
            buf.setData(source.data(mime))
            if buf.size() > remaining:
                return self.warn('image_limit')
            buf.open(QIODevice.ReadOnly)
            reader = QImageReader(buf, mime[6:].encode())
            reader.setAutoDetectImageFormat(False)
            reader.setAutoTransform(True)
            size = reader.size()
            if size.width() * size.height() > 64000000:
                return self.warn('image_limit')
            image = reader.read()
        else:
            image = source.imageData()
            if isinstance(image, QPixmap):
                image = image.toImage()
        if not isinstance(image, QImage) or image.isNull():
            return self.warn('image_invalid')
        if image.width() * image.height() > 64000000:
            return self.warn('image_limit')
        # Keep encoded clipboard formats intact. Only native bitmaps need a PNG conversion.
        if not mime:
            mime = 'image/png'
            buf.open(QIODevice.WriteOnly)
            if not image.save(buf, 'PNG'):
                return self.warn('image_invalid')
            if buf.size() > remaining:
                return self.warn('image_limit')
        self.images.append((buf.size(), f'data:{mime};base64,' + base64.b64encode(buf.data()).decode()))
        preview = QToolButton()
        preview.setText('×')
        preview.setToolButtonStyle(Qt.ToolButtonTextBesideIcon)
        preview.setIconSize(QSize(42, 42))
        preview.setIcon(QIcon(QPixmap.fromImage(image.scaled(84, 84, Qt.KeepAspectRatio, Qt.SmoothTransformation))))
        preview.setToolTip(self.t('移除图片', 'Remove image'))
        preview.setAccessibleName(preview.toolTip())
        preview.clicked.connect(self.remove_image)
        self.previews.addWidget(preview)
        self.note.clear()
        self.controls()

    def remove_image(self):
        index = self.previews.indexOf(self.sender())
        self.images.pop(index)
        self.previews.takeAt(index).widget().deleteLater()
        self.note.clear()
        self.controls()
        self.entry.setFocus()

    def clear_images(self):
        self.images.clear()
        while self.previews.count():
            self.previews.takeAt(0).widget().deleteLater()

    def submit(self):
        if self.send.isEnabled():
            text = self.entry.toPlainText()
            if len(text.encode('utf-16-le')) > 48000:
                self.note.setText(self.t('消息过长', 'Message too long'))
                return
            fields = dict(text=text, files=[f for f in self.files if f['token'] in text])
            if self.images:
                fields['images'] = [url for _, url in self.images]
            self.request('send', **fields)

    def request(self, kind, **fields):
        if self.pending or not self.isVisible():
            return
        if not emit(kind, **fields):
            self.note.setText(self.t('请减少文件或文字数量', 'Use fewer files or less text'))
            return
        self.note.clear()
        self.pending = kind
        self.controls()

    def receive(self, data):
        if not self.isVisible():
            return
        t = self.t
        if data['type'] == 'result':
            if data['op'] != self.pending:
                return
            self.pending = None
            if not data['ok']:
                self.warn(data.get('error'))
            elif data['op'] == 'send':
                self.files = []
                self.clear_images()
                self.entry.clear()
            elif data['op'] == 'drop':
                text = self.entry.toPlainText()
                current = [f for f in self.files if f['token'] in text]
                new = [f for f in data['files'] if f not in current]
                if len(current + new) <= 20:
                    self.files = current + new
                    if new:
                        self.entry.appendPlainText(' '.join(f['token'] for f in new) + ' ')
                        self.entry.setFocus()
                else:
                    self.note.setText(t('最多 20 个文件', 'Up to 20 files'))
            self.controls()
            return
        if not data.get('enabled'):
            self.clear()
            self.note.setText(t('请检查 CoBot 是否已启用', 'Check that CoBot is enabled'))
            return
        if not self.view:
            self.note.clear()
        self.history.show_messages(data, self.view, self.pet)
        if self.view.get('tasks') != data['tasks']:
            self.show_tasks(data['tasks'])
        self.view = data
        self.controls()

    def show_tasks(self, tasks):
        def state(label):
            return self.t(STATES.get(label, label), label.replace('_', ' ').capitalize())

        selected = self.task_choice.currentData()
        self.task_choice.clear()
        entries = []
        for task in tasks:
            lines = [f"{task['title']}  ·  {state(task['status'])}"]
            for project in task['projects']:
                title = project['title']
                if project['workspace'] != title:
                    title = f"{project['workspace']} · {title}"
                lines.append(f"{title}  {state(project['status'])}")
            entries.append('\n'.join(lines))
            if task.get('active'):
                self.task_choice.addItem(task['title'], task['id'])
                if task['id'] == selected:
                    self.task_choice.setCurrentIndex(self.task_choice.count() - 1)
        self.task_details.setPlainText('\n\n'.join(entries) or self.t('暂无任务', 'No recent tasks'))


class Pet(FileDrop, QWidget):
    packet = Signal(dict)
    finished = Signal()

    def __init__(self):
        super().__init__(None, FLOAT)
        self.setAttribute(Qt.WA_TranslucentBackground)
        self.setAttribute(Qt.WA_ShowWithoutActivating)
        self.setAcceptDrops(True)
        self.packet.connect(self.receive)
        self.finished.connect(QApplication.quit)
        self.pack = self.options = {}
        self.menu = None
        self.menu_style = ''
        self.chat_palette = QPalette()
        self.mood = self.activity = 'idle'
        self.label = ActivityLabel(self)
        self.success = timer(self, self.refresh_label)
        self.unread = self.sleeping = self.moving = self.dragged = False
        self.chat = self.movie = self.buffer = self.asset = self.action = self.press = None
        self.anchor = self.offset = QPoint()
        self.active_count = 0
        self.overview = ''
        self.task_alert = None
        self.bubble = QWidget(None, FLOAT)
        self.bubble.installEventFilter(self)
        self.bubble.setAttribute(Qt.WA_ShowWithoutActivating)
        self.bubble.setFixedWidth(270)
        box = QVBoxLayout(self.bubble)
        self.notice = plain(box, BubbleLabel)
        self.notice.setFixedWidth(self.bubble.rect().marginsRemoved(box.contentsMargins()).width())
        self.has_preview = False
        actions = QHBoxLayout()
        box.addLayout(actions)
        self.reply = button(actions, '', self.open_notice)
        self.later = button(actions, '', lambda: self.ack('snooze'))
        self.dismiss = button(actions, '×', lambda: self.ack('dismiss'))
        self.expire = timer(self, self.close_bubble)
        self.reaction = timer(self, self.resume)
        self.dream = timer(self, self.sleep)
        self.stroll = timer(self, self.wander)
        self.step = timer(self, self.walk, False)
        self.gaze = timer(self, self.update, False)
        self.click = timer(self, self.toggle)
        self.focus = timer(self, self.restore)
        self.image = QPixmap()
        app = QApplication.instance()
        app.screenRemoved.connect(self.refit)
        app.screenAdded.connect(self.refit)

    def t(self, zh, en):
        return zh if self.pack.get('lang') == 'zh' else en

    def area(self, point):
        return (QApplication.screenAt(point) or QApplication.primaryScreen()).availableGeometry()

    def refresh_label(self):
        self.label.present('success' if self.success.isActive() else self.activity)

    def update_activity(self, data):
        action = data.get('action')
        key = data.get('activity', data.get('mood'))
        if key is not None:
            if data.get('mood') == 'waiting':
                key = 'waiting'
            elif key == 'speaking':
                key = 'writing'
            self.activity = key if isinstance(key, str) and key in ACTIVITIES and key != 'success' else 'idle'
        # Completion is transient and independent of motion or the avatar's available clips.
        if action or (key and key != 'idle'):
            if (action or key) == 'success' and self.activity != 'waiting' and self.mood != 'waiting':
                self.success.start(3000)
            else:
                self.success.stop()
                if self.action == 'success':
                    self.resume()

    def moveEvent(self, event):
        self.refresh_label()

    def showEvent(self, event):
        self.refresh_label()

    def hideEvent(self, event):
        self.label.hide()

    def refit(self):
        area = self.area(self.anchor + self.rect().center())
        self.anchor = fit(self.anchor, self.size(), area)
        self.move(self.anchor)
        if self.chat:
            self.place(self.chat)
        if self.bubble.isVisible():
            self.place(self.bubble)
        self.refresh_label()

    def place(self, window):
        area = self.area(self.geometry().center())
        x = self.x() - window.width() - 10
        if x < area.left():
            x = self.geometry().right() + 10
        window.move(fit(QPoint(x, self.geometry().center().y() - window.height() // 2), window.size(), area))

    def save(self):
        emit('position', x=self.anchor.x(), y=self.anchor.y())

    def reset(self, save=True):
        self.anchor = QApplication.primaryScreen().availableGeometry().bottomRight() - self.rect().bottomRight() - QPoint(32, 32)
        self.refit()
        if save:
            self.save()
            self.restore()

    def restore(self):
        self.focus.stop()
        self.show()
        self.wake()

    def close_bubble(self):
        self.expire.stop()
        self.bubble.hide()
        self.notice.clear()
        self.has_preview = False
        self.task_alert = None
        self.refresh_label()

    def ack(self, op):
        self.close_bubble()
        self.unread = False
        self.update()
        emit(op)

    def eventFilter(self, obj, event):
        if (obj is self.bubble and self.task_alert and event.type() == QEvent.MouseButtonRelease
                and event.button() == Qt.LeftButton):
            self.open_notice()
            return True
        return super().eventFilter(obj, event)

    def open_notice(self):
        if self.task_alert:
            self.open_main('task', taskAlert=self.task_alert)
        else:
            self.show_chat()

    def open_main(self, target, **fields):
        if self.chat:
            self.chat.close()
        self.close_bubble()
        emit('open', target=target, **fields)

    def show_chat(self, tab=0):
        self.click.stop()
        self.close_bubble()
        self.unread = False
        self.wake()
        if not self.chat:
            self.chat = Chat(self)
            self.chat.setPalette(self.chat_palette)
        if not self.chat.isVisible():
            self.place(self.chat)
            self.chat.show()
            emit('panel', visible=True)
        self.chat.setWindowTitle(self.name)
        self.chat.tabs.setCurrentIndex(tab)
        self.chat.raise_()
        self.chat.activateWindow()
        if tab == 0:
            self.chat.entry.setFocus()

    def toggle(self):
        if self.chat and self.chat.isVisible():
            self.chat.close()
        else:
            self.show_chat()

    def attach(self, paths):
        self.show_chat()
        self.chat.attach(paths)

    def resume(self):
        self.action = None
        self.play()

    def play(self, action=None):
        if action and action in self.pack['actions'] and self.moving:
            self.action = action
            self.asset = None
            self.reaction.start(1600)
        state = 'sleeping' if self.sleeping else self.mood
        clip = self.pack['actions'].get(self.action) or self.pack['states'].get(state)
        asset = clip if self.moving and clip else self.pack['idle']
        if asset == self.asset:
            return
        if self.movie:
            self.movie.stop()
            self.movie.deleteLater()
            self.movie = self.buffer = None
        self.asset = asset
        self.image = QPixmap()
        raw, fmt = art(asset)
        if fmt == b'webp' and asset != self.pack['idle']:
            self.buffer = QBuffer(self)
            self.buffer.setData(raw)
            self.buffer.open(QIODevice.ReadOnly)
            self.movie = QMovie(self.buffer, fmt, self)
            self.buffer.setParent(self.movie)
            if self.movie.isValid():
                self.movie.frameChanged.connect(self.update)
                self.movie.start()
        if not self.image.loadFromData(raw):
            self.image.loadFromData(art(self.pack["idle"])[0])
        self.update()

    def paintEvent(self, event):
        frame = self.movie.currentPixmap() if self.movie else self.image
        paint = QPainter(self)
        paint.setRenderHint(QPainter.SmoothPixmapTransform)
        paint.setRenderHint(QPainter.Antialiasing)
        point = QPoint()
        if self.moving and self.options.get('follow') and self.mood == 'idle' and not self.action and not self.sleeping:
            point = QCursor.pos() - self.geometry().center()
            point = QPoint(max(-4, min(4, point.x() // 40)), max(-3, min(3, point.y() // 40)))
        paint.drawPixmap(self.rect().adjusted(4, 4, -4, -4).translated(point), self.image if frame.isNull() else frame)
        if self.unread:
            paint.setPen(Qt.white)
            paint.setBrush(QColor('#ff4e50'))
            paint.drawEllipse(self.width() - 21, 5, 13, 13)
        paint.end()

    def sleep(self):
        self.sleeping = True
        self.stroll.stop()
        self.refresh_label()
        self.play()

    def wake(self):
        self.dream.stop()
        self.stroll.stop()
        self.step.stop()
        self.sleeping = False
        self.move(self.anchor)
        self.refresh_label()
        if self.moving and self.mood == 'idle':
            self.dream.start(600000)
            if self.options.get('wander') and not self.options.get('locked'):
                self.stroll.start(75000)
        self.play()

    def wander(self):
        self.index = 0
        self.step.start(40)

    def walk(self):
        self.index += 1
        if (self.index >= 60 or self.press is not None or self.underMouse() or self.bubble.isVisible()
                or self.chat and self.chat.isVisible()):
            self.step.stop()
            self.move(self.anchor)
            self.stroll.start(75000)
            return
        phase = math.pi * self.index / 60
        area = self.area(self.geometry().center())
        direction = 1 if self.anchor.x() < area.center().x() else -1
        delta = QPoint(round(direction * 28 * math.sin(phase)), round(-5 * abs(math.sin(phase * 6))))
        self.move(fit(self.anchor + delta, self.size(), area))

    def mousePressEvent(self, event):
        if event.button() == Qt.LeftButton:
            self.step.stop()
            self.press = event.globalPosition().toPoint()
            self.offset = self.press - self.pos()
            self.dragged = False

    def mouseMoveEvent(self, event):
        if self.press is None:
            return
        point = event.globalPosition().toPoint()
        if (point - self.press).manhattanLength() > 4:
            self.dragged = True
        if self.dragged and not self.options.get('locked'):
            self.anchor = point - self.offset
            self.refit()

    def mouseReleaseEvent(self, event):
        if event.button() != Qt.LeftButton or self.press is None:
            return
        self.press = None
        self.wake()
        if self.dragged:
            self.save()
        else:
            self.click.start(QApplication.doubleClickInterval())

    def mouseDoubleClickEvent(self, event):
        self.click.stop()
        self.press = None
        self.play('petted')

    def set_theme(self, theme):
        # Ask Qt to style this companion process. Some platform plugins ignore
        # the hint, so keep a matching dialog palette available as a fallback.
        hints = QApplication.styleHints()
        scheme = {'light': Qt.ColorScheme.Light, 'dark': Qt.ColorScheme.Dark}.get(theme, Qt.ColorScheme.Unknown)
        hints.setColorScheme(scheme)
        self.label.theme = theme
        self.label.update()
        self.menu_style = ''
        self.chat_palette = QPalette()
        if theme in ('light', 'dark'):
            bg, text, hover = (('#25262b', '#f3f4f6', '#41434b') if theme == 'dark'
                               else ('#ffffff', '#202124', '#e9ebef'))
            if hints.colorScheme() != scheme:
                self.chat_palette = QPalette(QColor(bg))
                self.chat_palette.setColor(QPalette.Base, QColor('#1d1e22' if theme == 'dark' else bg))
            self.menu_style = (f'QMenu {{ background-color: {bg}; color: {text}; '
                               f'selection-background-color: {hover}; selection-color: {text}; }}')
        if self.chat:
            self.chat.setPalette(self.chat_palette)
        if self.menu:
            self.menu.setStyleSheet(self.menu_style)

    def contextMenuEvent(self, event):
        t = self.t
        self.menu = menu = QMenu(self)
        menu.setStyleSheet(self.menu_style)
        tabs = [menu.addAction(t('快速对话', 'Quick chat')), menu.addAction(t('任务进度', 'Tasks'))]
        menu.addSeparator()
        main = {menu.addAction(name): target for name, target in [
            (t('打开 CoBot', 'Open CoBot'), 'cobot'), (t('记忆库', 'Memory library'), 'library'),
            (t('小助手设置', 'Assistant settings'), 'settings')]}
        menu.addSeparator()
        characters = menu.addMenu(t('切换角色', 'Character'))
        ids = {}
        for item in self.pack['characters']:
            key = characters.addAction(item['name'].replace('&', '&&'))
            key.setCheckable(True)
            key.setChecked(item['id'] == self.pack['selected'])
            ids[key] = item['id']
        appearance = menu.addMenu(t('外观与互动', 'Appearance and motion'))
        position = menu.addMenu(t('位置', 'Position'))
        options = {}
        for group, name, key in [
            (appearance, t('桌宠动画', 'Animate pet'), 'motion'),
            (appearance, t('视线跟随', 'Follow pointer'), 'follow'),
            (appearance, t('空闲活动', 'Idle activities'), 'wander'),
            (appearance, t('关闭气泡提醒', 'Mute bubbles'), 'quiet'),
            (position, t('固定位置', 'Lock position'), 'locked'),
        ]:
            action = group.addAction(name)
            action.setCheckable(True)
            action.setChecked(bool(self.options.get(key)))
            options[action] = key
        reset = position.addAction(t('重置位置', 'Reset position'))
        menu.addSeparator()
        pause = menu.addAction(t('隐藏 30 分钟', 'Hide for 30 minutes'))
        hide = menu.addAction(t('关闭桌宠', 'Turn off desktop pet'))
        selected = menu.exec(event.globalPos())
        self.menu = None
        if selected in tabs:
            self.show_chat(tabs.index(selected))
        elif selected in main:
            self.open_main(main[selected])
        elif selected in ids:
            emit('select', id=ids[selected])
        elif selected in options:
            emit('options', options={options[selected]: selected.isChecked()})
        elif selected == reset:
            self.reset()
        elif selected == hide:
            emit('hide')
        elif selected == pause:
            if self.chat:
                self.chat.close()
            self.close_bubble()
            self.hide()
            self.focus.start(1800000)
        menu.deleteLater()

    def setup(self, data):
        first = not self.pack
        if self.chat and self.pack.get('lang') != data.get('lang'):
            self.chat.close()
            self.chat.deleteLater()
            self.chat = None
        self.pack = data
        self.set_theme(data.get('theme'))
        self.options = opts = data['options']
        self.name = opts.get('nickname') or 'CoBot'
        if data.get('portrait'):
            icon = QPixmap()
            if icon.loadFromData(art(data['portrait'])[0]):
                self.setWindowIcon(QIcon(icon))
        self.setFixedSize(opts.get('size', 112), opts.get('size', 112))
        self.setWindowOpacity(opts.get('opacity', 100) / 100)
        self.label.setWindowOpacity(self.windowOpacity())
        self.setWindowFlag(Qt.WindowTransparentForInput, bool(opts.get('clickThrough')))
        self.bubble.setWindowFlag(Qt.WindowTransparentForInput, bool(opts.get('clickThrough')))
        for action in (self.reply, self.later, self.dismiss):
            action.setVisible(not opts.get('clickThrough'))
        self.moving = data['motion']
        self.gaze.stop()
        if self.moving and opts.get('follow'):
            self.gaze.start(120)
        self.reaction.stop()
        self.action = None
        self.close_bubble()
        if self.chat:
            self.chat.setWindowTitle(self.name)
        if first and 'x' in data and 'y' in data:
            self.anchor = QPoint(round(data['x']), round(data['y']))
        elif first:
            self.reset(False)
        self.refit()
        self.wake()
        if not self.focus.isActive():
            self.show()
        if first:
            emit('ready')

    @Slot(dict)
    def receive(self, data):
        kind = data['type']
        if kind == 'quit':
            QApplication.quit()
        elif kind == 'setup':
            self.setup(data)
        elif kind == 'theme':
            self.set_theme(data.get('theme'))
        elif kind in ('view', 'result') and self.chat:
            self.chat.receive(data)
        elif kind == 'reset':
            self.reset()
        elif kind == 'status':
            self.unread = data.get('unread', self.unread)
            if (self.has_preview or self.task_alert) and data.get('clearBubble'):
                self.close_bubble()
            self.mood = data.get('mood', self.mood)
            self.update_activity(data)
            if 'activeCount' in data or 'overview' in data:
                self.active_count = count = data.get('activeCount', self.active_count)
                self.overview = data.get('overview', self.overview)
                self.setToolTip(self.overview or self.t(f'{count} 个进行中任务 · 点击对话', f'{count} active tasks · Click to chat'))
            if data.get('action') or 'mood' in data:
                self.wake()
                if data.get('action') != 'success' or self.success.isActive():
                    self.play(data.get('action'))
            if data.get('bubble') and self.isVisible() and not self.options.get('quiet') and not (
                    self.chat and self.chat.isVisible()):
                self.has_preview = bool(data.get('hasPreview'))
                self.notice.setText(data['bubble'])
                self.task_alert = data.get('taskAlert')
                if self.task_alert:
                    self.reply.setText(self.t('查看最新', 'View latest') if data.get('batch') else self.t('查看任务', 'View task'))
                else:
                    self.reply.setText(self.t('查看并回复', 'View and reply'))
                self.later.setVisible(not self.task_alert and not self.options.get('clickThrough'))
                self.later.setText(self.t('稍后提醒', 'Snooze'))
                self.bubble.adjustSize()
                self.place(self.bubble)
                self.bubble.show()
                self.expire.start(7000)
            if data.get('unread') is False:
                self.close_bubble()
            self.refresh_label()
            self.update()


def main():
    app = QApplication([])
    app.setQuitOnLastWindowClosed(False)
    pet = Pet()

    def read():
        # stdin is the private DSH pipe. Dispatch all widget work to the UI thread.
        limit = 3 * 1024 * 1024
        try:
            while line := sys.stdin.buffer.readline(limit + 1):
                if len(line) > limit:
                    break
                frame = json.loads(line)
                if frame.get('type') == 'quit':
                    break
                pet.packet.emit(frame)
        except (OSError, ValueError, AttributeError):
            pass
        finally:
            pet.finished.emit()

    Thread(target=read, daemon=True).start()
    sys.exit(app.exec())


if __name__ == '__main__':
    main()
