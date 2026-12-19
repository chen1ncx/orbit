package dev.orbit.wear.preview

import android.app.AlertDialog
import android.content.Context
import android.os.Bundle
import android.text.InputType
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.view.WindowManager
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.wear.compose.material3.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val Ink = Color(0xFF0C0E0B)
private val Panel = Color(0xFF20251C)
private val Quiet = Color(0xFFAAB3A0)
private val Paper = Color(0xFFF1F4EA)
private val Lilac = Color(0xFFD5C8FF)
private val Lime = Color(0xFFD6F6A2)
private val Peach = Color(0xFFFFCCB4)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_FULLSCREEN or
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        setContent { OrbitApp(this) }
    }
}

@Composable
private fun OrbitApp(activity: MainActivity) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val preferences = remember { context.getSharedPreferences("orbit_ui", Context.MODE_PRIVATE) }
    val systemDensity = LocalDensity.current
    val defaultDpi = remember { context.resources.displayMetrics.densityDpi }
    var uiDpi by remember { mutableIntStateOf(preferences.getInt("dpi", defaultDpi).coerceIn(200, 400)) }
    var page by remember { mutableStateOf("home") }
    var connection by remember { mutableStateOf<OrbitConnection?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var agents by remember { mutableStateOf(emptyList<OrbitAgent>()) }
    var selectedId by remember { mutableStateOf<String?>(null) }
    var invite by remember { mutableStateOf<OrbitInvite?>(null) }
    var task by remember { mutableStateOf<OrbitTask?>(null) }
    var taskPrompt by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var connected by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    var refresh by remember { mutableIntStateOf(0) }
    var active by remember { mutableStateOf(activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) }
    val api = remember(connection) { connection?.let(::OrbitApi) }
    val selected = agents.firstOrNull { it.id == selectedId && it.approved }
    val clock = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(now))

    DisposableEffect(activity) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_START) active = true
            if (event == Lifecycle.Event.ON_STOP) active = false
        }
        activity.lifecycle.addObserver(observer)
        onDispose { activity.lifecycle.removeObserver(observer) }
    }
    // An invitation is a credential. Protect only its explicitly requested page from capture.
    DisposableEffect(page) {
        if (page == "invite") activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        onDispose { activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE) }
    }
    LaunchedEffect(active) {
        while (active) { now = System.currentTimeMillis(); delay(1000) }
    }
    LaunchedEffect(Unit) {
        try { connection = OrbitConnection.load(context) }
        catch (e: Exception) { error = "配置无法读取，请重新设置连接" }
        loaded = true
    }
    LaunchedEffect(api, active, refresh) {
        val service = api ?: return@LaunchedEffect
        while (active) {
            try {
                agents = service.agents()
                connected = true
                if (selectedId == null) selectedId = agents.firstOrNull { it.approved }?.id
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { connected = false; error = orbitError(e) }
            delay(2000)
        }
    }
    LaunchedEffect(api, task?.id, active) {
        val service = api ?: return@LaunchedEffect
        val id = task?.id ?: return@LaunchedEffect
        while (active && task?.finished == false) {
            delay(1000)
            try { task = service.task(id) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { error = orbitError(e) }
        }
    }
    fun configure() {
        if (busy) return
        connectionDialog(context, connection) { value ->
            scope.launch {
                try {
                    OrbitConnection.save(context, value)
                    connection = value
                    agents = emptyList(); selectedId = null; invite = null; task = null
                    connected = false; error = null; refresh++
                } catch (e: Exception) { error = "保存连接失败，请重试" }
            }
        }
    }
    LaunchedEffect(loaded) {
        if (loaded && connection == null) configure()
    }
    fun perform(action: suspend (OrbitApi) -> Unit) {
        val service = api ?: return
        if (busy) return
        busy = true; error = null
        scope.launch {
            try { action(service) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { error = orbitError(e) + "；写入请求结果可能未知，请先刷新核对，勿重复提交。" }
            finally { busy = false }
        }
    }
    fun newTask() {
        val agent = selected ?: return
        if (busy || !connected || !agent.online || task?.finished == false) return
        promptDialog(context) { prompt ->
            perform { service ->
                task = service.createTask(agent.id, prompt)
                taskPrompt = prompt
                page = "task"
            }
        }
    }
    BackHandler(page != "home") { page = "home"; invite = null }
    CompositionLocalProvider(LocalDensity provides Density(uiDpi / 160f, systemDensity.fontScale)) {
    MaterialTheme(
        colorScheme = ColorScheme(
            primary = Lime, onPrimary = Color(0xFF1C2B0A), primaryContainer = Color(0xFF334326),
            onPrimaryContainer = Lime, secondary = Lilac, onSecondary = Color(0xFF302349),
            secondaryContainer = Color(0xFF352B46), onSecondaryContainer = Color(0xFFE8DEFF),
            background = Ink, onBackground = Paper, surfaceContainer = Panel,
            onSurface = Paper, onSurfaceVariant = Quiet
        ), motionScheme = MotionScheme.expressive()
    ) {
        val round = LocalConfiguration.current.isScreenRound
        Column(Modifier.fillMaxSize().background(Ink)
            .padding(horizontal = if (round) 22.dp else 10.dp)
            .padding(top = if (round) 14.dp else 5.dp, bottom = if (round) 14.dp else 5.dp)) {
            Row(Modifier.fillMaxWidth().height(18.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("ORBIT", fontSize = 8.sp, lineHeight = 10.sp, color = Quiet, letterSpacing = 1.6.sp, modifier = Modifier.weight(1f))
                Text(if (connected) "服务已连接" else if (connection == null) "未配置" else "服务未连接",
                    fontSize = 8.sp, lineHeight = 10.sp, color = if (connected) Lime else Peach)
                Spacer(Modifier.width(6.dp))
                Text(clock, fontSize = 8.sp, lineHeight = 10.sp)
            }
            Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (!loaded) {
                    Heading("正在读取", "从手表私有存储加载连接")
                } else if (connection == null && page != "settings") {
                    Heading("连接你的 Agent", "真实连接 · 无演示数据")
                    Bubble("先配置中转服务", "输入服务地址和 Owner token。凭据仅保存在手表 App 私有目录，不会显示。")
                    Action("配置连接", Icons.Rounded.Tune, onClick = ::configure)
                    Note("公网请用 HTTPS；HTTP 仅用于可信私有局域网测试。")
                } else when (page) {
                    "home" -> {
                        Heading("你的 Agent", "手机执行，手表掌控")
                        val agent = selected
                        if (agent != null) {
                            AgentCard(agent, true) { page = "agents" }
                            Action("新任务", Icons.Rounded.Add,
                                enabled = !busy && connected && agent.online && task?.finished != false, onClick = ::newTask)
                            if (task?.finished == false) Note("有任务正在进行，请到底部「任务」查看。")
                        } else {
                            Bubble("尚未选择 Agent", "到 Agent 页面添加、批准或选择一个 Agent。")
                            Action("去添加 Agent", Icons.Rounded.Link, onClick = { page = "agents" })
                        }
                    }
                    "agents" -> {
                        Heading("Agent 列表", "批准后才能下达任务")
                        if (agents.isEmpty()) Note("暂无 Agent；请先添加连接。")
                        agents.forEach { agent ->
                            AgentCard(agent, selectedId == agent.id) { if (agent.approved) selectedId = agent.id }
                            if (!agent.approved) Action("批准 ${agent.name}", Icons.Rounded.Check, enabled = !busy && connected) {
                                AlertDialog.Builder(context).setTitle("批准连接？")
                                    .setMessage("只批准你认识的 Agent：${agent.name}（${agent.adapter}）。批准后它可接收任务。")
                                    .setNegativeButton("返回", null).setPositiveButton("批准") { _, _ ->
                                        perform { service -> service.approve(agent.id); agents = service.agents(); refresh++ }
                                    }.show()
                            }
                            if (agent.approved) Action("撤销 ${agent.name}", Icons.Rounded.LinkOff, enabled = !busy && connected) {
                                AlertDialog.Builder(context).setTitle("撤销 Agent？")
                                    .setMessage("撤销 ${agent.name} 的访问权限？")
                                    .setNegativeButton("返回", null).setPositiveButton("撤销") { _, _ ->
                                        perform { service -> service.revoke(agent.id); agents = service.agents(); refresh++ }
                                    }.show()
                            }
                        }
                        Action("添加 Agent", Icons.Rounded.Link, enabled = !busy && connected, onClick = { page = "pair" })
                    }
                    "pair" -> {
                        Heading("添加 Agent", "一次性邀请 · 需手动批准")
                        Bubble("先准备插件", "在运行 DSH 的机器上使用 github.com/chen1ncx/orbit。先配对，再把 plugin/dsh 装进 DSH 并重启。")
                        Note("邀请是临时密钥。仅在你点击下方按钮后生成，请勿公开或截图。")
                        Action("生成一次性邀请", Icons.Rounded.Link, enabled = !busy && connected) {
                            perform { service -> invite = service.invite(); page = "invite" }
                        }
                    }
                    "invite" -> {
                        val current = invite
                        val seconds = current?.let { ((it.expiresAt - now).coerceAtLeast(0) + 999) / 1000 } ?: 0
                        Heading("连接邀请", if (seconds > 0) "${seconds} 秒后过期 · 请勿公开" else "邀请已过期")
                        if (current != null && seconds > 0) {
                            Bubble("一次性邀请（密钥）", current.value)
                            Bubble("在 Agent 设备执行", "orbit-agent plugin-pair --server ${connection!!.server} --invite-stdin")
                            Note("把上方一次性邀请粘贴到标准输入；再安装仓库里的 plugin/dsh 到 DSH 并重启。不要把 Owner token 交给 Agent。")
                        } else Note("返回后重新生成；旧邀请不可继续使用。")
                        Action("查看待批准 Agent", Icons.Rounded.Check, onClick = { invite = null; page = "agents" })
                    }
                    "task" -> {
                        Heading("任务", task?.let { statusLabel(it.status) } ?: "尚无任务")
                        task?.let { current ->
                            Bubble("任务请求", taskPrompt.ifEmpty { "当前任务" })
                            Bubble("真实输出", current.text.ifEmpty { if (current.finished) "服务未返回文本" else "等待 Agent 输出…" })
                            if (current.error.isNotEmpty()) Bubble("任务错误", current.error)
                            Note("${current.status} · ${current.eventCount} 条事件\n任务 ID：${current.id}")
                            if (!current.finished) {
                                Note("每秒读取真实任务状态；尚不支持逐工具确认。")
                                Action(if (current.status == "cancelling") "正在取消" else "取消任务", Icons.Rounded.Close,
                                    enabled = !busy && connected && current.status != "cancelling") {
                                    perform { service -> service.cancel(current.id); task = service.task(current.id) }
                                }
                            }
                        } ?: Note("尚无任务。请回首页，向当前 Agent 发起新任务。")
                    }
                    "settings" -> {
                        Heading("设置", "界面与连接")
                        Action("界面 DPI · $uiDpi", Icons.Rounded.TextFields) {
                            dpiDialog(context, uiDpi, defaultDpi, preview = { uiDpi = it }) { value ->
                                uiDpi = value
                                preferences.edit().putInt("dpi", value).apply()
                            }
                        }
                        Note("DPI 低显示更多，高则界面更大。仅调整 Orbit，保留系统字体缩放。")
                        Bubble("中转地址", connection?.server ?: "尚未配置")
                        Note(if (connection?.cleartext == true) "注意：私有局域网 HTTP 不加密，Owner token 会在网络上传输。仅在可信测试网络使用；正式使用请配 HTTPS。" else "推荐 HTTPS 加密连接；请妥善保管 Owner token。")
                        Action("修改连接", Icons.Rounded.Tune, enabled = !busy, onClick = ::configure)
                        Action("重新读取 / 刷新", Icons.Rounded.Refresh, enabled = !busy) {
                            scope.launch {
                                try {
                                    val next = OrbitConnection.load(context)
                                    if (next != connection) { agents = emptyList(); selectedId = null; task = null; invite = null; connected = false }
                                    connection = next; error = null; refresh++
                                } catch (e: Exception) { error = "配置无法读取，请检查私有配置文件" }
                            }
                        }
                        Note("Wear Material 3 · 1.5.6\n原生 Compose · Expressive motion")
                    }
                }
                if (busy) Note("正在请求服务，请勿重复操作…")
                error?.let { message ->
                    Bubble("连接 / 操作提示", message)
                    Action("清除提示", Icons.Rounded.Close, onClick = { error = null })
                }
            }
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(24.dp)).background(Color(0xFF191D16)).padding(horizontal = 3.dp),
                horizontalArrangement = Arrangement.SpaceEvenly, verticalAlignment = Alignment.CenterVertically) {
                Nav("首页", Icons.Rounded.Home, page == "home") { page = "home"; invite = null }
                Nav("Agent", Icons.Rounded.AutoAwesome, page in listOf("agents", "pair", "invite")) { page = "agents"; invite = null }
                Nav("任务", Icons.Rounded.Layers, page == "task") { page = "task"; invite = null }
                Nav("设置", Icons.Rounded.Tune, page == "settings") { page = "settings"; invite = null }
            }
        }
    }
    }
}

private fun statusLabel(value: String): String = when (value) {
    "running" -> "执行中"
    "cancelling" -> "正在取消"
    "completed" -> "已完成"
    "cancelled", "canceled" -> "已取消"
    "failed" -> "执行失败"
    "interrupted" -> "连接中断"
    else -> value
}

private fun dpiDialog(context: Context, initial: Int, defaultDpi: Int, preview: (Int) -> Unit, save: (Int) -> Unit) {
    val fields = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL; setPadding(16, 4, 16, 4) }
    val description = TextView(context).apply {
        text = "200–400 DPI，步长 1。\n低：显示更多；高：界面更大。\n拖动立即预览；取消恢复原值。"
        textSize = 12f
    }
    val value = EditText(context).apply {
        hint = "DPI"; setSingleLine(); inputType = InputType.TYPE_CLASS_NUMBER
        setText(initial.toString())
    }
    val slider = SeekBar(context).apply { max = 200; progress = initial - 200 }
    var syncing = false
    var committed = false
    fun update(dpi: Int) {
        if (syncing) return
        syncing = true
        slider.progress = dpi - 200
        if (value.text.toString() != dpi.toString()) {
            value.setText(dpi.toString()); value.setSelection(value.text.length)
        }
        value.error = null
        preview(dpi)
        syncing = false
    }
    slider.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
        override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) { if (fromUser) update(progress + 200) }
        override fun onStartTrackingTouch(seekBar: SeekBar?) = Unit
        override fun onStopTrackingTouch(seekBar: SeekBar?) = Unit
    })
    value.addTextChangedListener(object : TextWatcher {
        override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
        override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
        override fun afterTextChanged(s: Editable?) {
            if (syncing) return
            val dpi = s.toString().toIntOrNull()
            if (dpi != null && dpi in 200..400) update(dpi)
        }
    })
    fields.addView(description); fields.addView(value); fields.addView(slider)
    val scroll = ScrollView(context).apply { addView(fields) }
    val dialog = AlertDialog.Builder(context).setTitle("界面 DPI").setView(scroll)
        .setNegativeButton("取消", null).setNeutralButton("恢复默认", null).setPositiveButton("保存", null).create()
    dialog.setOnDismissListener { if (!committed) preview(initial) }
    dialog.setOnShowListener {
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener { update(defaultDpi.coerceIn(200, 400)) }
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val dpi = value.text.toString().toIntOrNull()
            if (dpi == null || dpi !in 200..400) value.error = "请输入 200–400"
            else { committed = true; save(dpi); dialog.dismiss() }
        }
    }
    dialog.show()
}

private fun connectionDialog(context: Context, previous: OrbitConnection?, save: (OrbitConnection) -> Unit) {
    val fields = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL; setPadding(16, 4, 16, 4) }
    val notice = TextView(context).apply { text = "HTTPS 推荐。私网 HTTP 不加密，密钥可被同网监听。"; textSize = 12f }
    val server = EditText(context).apply {
        hint = "http://手机局域网IP:8787"; setSingleLine(); setText(previous?.server.orEmpty())
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
    }
    val token = EditText(context).apply {
        hint = if (previous == null) "Owner token" else "Owner token（留空保留）"
        setSingleLine(); inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
    }
    fields.addView(notice); fields.addView(server); fields.addView(token)
    val dialog = AlertDialog.Builder(context).setTitle("配置连接").setView(fields)
        .setNegativeButton("取消", null).setPositiveButton("保存", null).create()
    dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    dialog.setOnShowListener {
        dialog.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            try {
                val value = OrbitConnection.validated(server.text.toString(), token.text.toString().ifBlank { previous?.token.orEmpty() })
                if (value.cleartext) {
                    AlertDialog.Builder(context).setTitle("使用不加密的 HTTP？")
                        .setMessage("仅允许可信私有局域网测试。Owner token 和任务内容将明文传输，正式使用请改 HTTPS。")
                        .setNegativeButton("返回", null).setPositiveButton("知晓并保存") { _, _ -> save(value); token.text.clear(); dialog.dismiss() }.show()
                } else { save(value); token.text.clear(); dialog.dismiss() }
            } catch (_: Exception) { notice.text = "地址须为 http(s)://主机:端口，不含路径；Owner token 不能为空。" }
        }
    }
    dialog.show()
}

private fun promptDialog(context: Context, submit: (String) -> Unit) {
    val input = EditText(context).apply {
        hint = "输入要交给 Agent 的任务"; minLines = 2; maxLines = 5
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
    }
    val dialog = AlertDialog.Builder(context).setTitle("新任务").setView(input)
        .setNegativeButton("取消", null).setPositiveButton("发送", null).create()
    dialog.setOnShowListener {
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val value = input.text.toString().trim()
            if (value.isNotEmpty()) { submit(value); dialog.dismiss() } else input.error = "请输入任务"
        }
    }
    dialog.show()
}

@Composable
private fun Heading(title: String, subtitle: String) {
    Column(Modifier.padding(top = 4.dp, bottom = 3.dp, start = 4.dp)) {
        Text(title, fontSize = 21.sp, lineHeight = 25.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.7).sp)
        Text(subtitle, fontSize = 9.sp, lineHeight = 12.sp, color = Quiet)
    }
}

@Composable
private fun AgentCard(agent: OrbitAgent, selected: Boolean, onClick: () -> Unit) {
    Card(onClick = onClick, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(20.dp),
        colors = CardDefaults.cardColors(containerColor = Panel), contentPadding = PaddingValues(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Rounded.AutoAwesome, null, Modifier.size(24.dp), tint = if (selected) Lime else Lilac)
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f)) {
                Text(agent.name, fontSize = 13.sp, lineHeight = 17.sp, fontWeight = FontWeight.Bold)
                Text("${agent.adapter} · ${if (agent.online) "在线" else "离线"}", fontSize = 9.sp, lineHeight = 12.sp, color = Quiet)
                Text(if (!agent.approved) "待 Owner 批准" else if (selected) "已批准 · 当前选择" else "已批准 · 点击选择",
                    fontSize = 9.sp, lineHeight = 12.sp, color = if (agent.approved) Lime else Peach)
            }
        }
    }
}

@Composable
private fun Action(label: String, icon: ImageVector, enabled: Boolean = true, onClick: () -> Unit) {
    Button(onClick = onClick, enabled = enabled, modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(horizontal = 10.dp, vertical = 7.dp)) {
        Icon(icon, null, Modifier.size(17.dp)); Spacer(Modifier.width(5.dp))
        Text(label, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Bold)
    }
}

@Composable
private fun Bubble(title: String, body: String) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Panel).padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(title, fontSize = 10.sp, lineHeight = 13.sp, color = Lime, fontWeight = FontWeight.Bold)
        Text(body, fontSize = 12.sp, lineHeight = 17.sp)
    }
}

@Composable
private fun Note(text: String) {
    Text(text, fontSize = 9.sp, lineHeight = 13.sp, color = Quiet, modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp))
}

@Composable
private fun RowScope.Nav(label: String, icon: ImageVector, selected: Boolean, onClick: () -> Unit) {
    val tint = if (selected) Ink else Quiet
    Column(Modifier.weight(1f).heightIn(min = 48.dp).clip(RoundedCornerShape(16.dp))
        .background(if (selected) Lime else Color.Transparent)
        .semantics { contentDescription = label; this.selected = selected }
        .clickable(role = Role.Tab, onClick = onClick).padding(vertical = 5.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
        Icon(icon, null, Modifier.size(17.dp), tint = tint)
        Spacer(Modifier.height(2.dp))
        Text(label, fontSize = 9.sp, lineHeight = 12.sp, color = tint,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal, maxLines = 1)
    }
}
