; 安装器运行日志:写入用户机固定路径,与桌面端 userData/logs 目录对齐。
; 实测本工具链 FileWrite 输出无 BOM 的单字节文本(ASCII,UTF-8 兼容);桌面端
; 读取时按 BOM 判定,无 BOM 走 UTF-8 解码,与 installer-log.ts 的兼容路径一致。
; 行格式约定:[YYYYMMDDHHMMSS] LEVEL 消息;桌面端只导入 ERROR/WARN 行。
; @author logic
; @date 2026-09-24

!include "FileFunc.nsh"
!include "TextFunc.nsh"

; 上报版本号:electron-builder 26.x 的 makensis defines 实际只传 VERSION(安装器
; pass 为完整版本,卸载器 pass 为 shortVersion),从不传 PRODUCT_VERSION;旧实现
; 假设命令行会传 PRODUCT_VERSION 导致 app_version 恒为空串。层级:PRODUCT_VERSION
; 优先(兼容手工 makensis 调试)、VERSION 次之、空串兜底(避免 warning 6000 被
; 当作错误)。外层 !ifndef 允许命令行直接覆盖,便于探针脚本验证。
; @author logic
; @date 2026-09-29
!ifndef INSTALLER_LOG_APP_VERSION
  !ifdef PRODUCT_VERSION
    !define INSTALLER_LOG_APP_VERSION "${PRODUCT_VERSION}"
  !else ifdef VERSION
    !define INSTALLER_LOG_APP_VERSION "${VERSION}"
  !else
    !define INSTALLER_LOG_APP_VERSION ""
  !endif
!endif

; 安装器日志直传端点与共享密钥由构建期可选注入；未注入时静默跳过上报。
!ifdef INSTALLER_BUILD_DIR
  !if /FileExists "${INSTALLER_BUILD_DIR}\installer-log-config.nsh"
    !include "${INSTALLER_BUILD_DIR}\installer-log-config.nsh"
  !endif
!endif
!ifndef INSTALLER_LOG_UPLOAD_URL
  !define INSTALLER_LOG_UPLOAD_URL ""
!endif
!ifndef INSTALLER_LOG_UPLOAD_KEY
  !define INSTALLER_LOG_UPLOAD_KEY ""
!endif

; Electron 的 userData 目录取自包名;scoped 包名中的 / 需转为 \(与 uninstall.nsh 的双候选路径保持一致)。
!ifdef APP_PACKAGE_NAME
  !searchreplace INSTALLER_LOG_APP_DIR "${APP_PACKAGE_NAME}" "/" "\"
!else
  !define INSTALLER_LOG_APP_DIR "${PRODUCT_FILENAME}"
!endif

; 日志变量仅在安装器构建存在:卸载器 pass 不初始化也不引用,
; 未守卫会触发 makensis 6001(never set)且被当作错误。
; InstallerLocale/InstallerPid 为 raw 通道身份补齐:系统 locale(BCP-47)
; 与安装器进程 pid,同样仅安装器构建需要。
; @author logic
; @date 2026-09-29
!ifndef BUILD_UNINSTALLER
  Var InstallerLogDir
  Var InstallerLogPath
  Var InstallerInstallId
  Var InstallerLocale
  Var InstallerPid
!endif

; 初始化日志路径并写入首条记录;失败(目录不可写)时后续写入静默跳过。
!macro InstallerLogInit
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  StrCpy $0 "$APPDATA\${INSTALLER_LOG_APP_DIR}\logs"
  CreateDirectory "$0"
  ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
  StrCpy $InstallerLogDir $0
  StrCpy $InstallerLogPath "$0\installer-$3$2$1-$5$6$7.log"
  Call InstallerEnsureInstallId
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  !insertmacro InstallerLogWrite INFO "installer started: ${PRODUCT_NAME} ${INSTALLER_LOG_APP_VERSION}"
!macroend

; 安装器专属安装 ID:与应用端 install-id.txt 分开维护(NSIS 与 Electron 的文件
; 编码不同,共用一个文件会互相读到乱码);服务端可经 upload_ip/时间/文件名关联。
; 同时采样系统 locale 与安装器进程 pid,补齐 raw 上传通道的身份字段。
; 函数体引用日志变量,仅安装器构建编译(卸载器 pass 变量未声明)。
; @author logic
; @date 2026-09-29
!ifndef BUILD_UNINSTALLER
Function InstallerEnsureInstallId
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  Push $R8
  Push $R9
  ; 系统默认 locale 名(BCP-47,如 zh-CN),与 Electron 端 app.getLocale() 语义
  ; 对齐;85 为 LOCALE_NAME_MAX_LENGTH。失败返回 0 且缓冲区内容未定义,
  ; 显式清空保证入库空串而非乱码(URL 亦不受污染)。
  System::Call 'kernel32::GetUserDefaultLocaleName(w .R5, i 85) i.s'
  Pop $R6
  ${If} $R6 == 0
    StrCpy $R5 ""
  ${EndIf}
  StrCpy $InstallerLocale $R5
  ; 安装器进程 pid(GetCurrentProcessId 不会失败):raw 通道此前恒 0,补齐后排障
  ; 可把日志行与安装器实例对上;十进制串直接拼 query。
  System::Call 'kernel32::GetCurrentProcessId() i.s'
  Pop $InstallerPid
  StrCpy $R0 "$InstallerLogDir\installer-install-id.txt"
  ClearErrors
  FileOpen $R1 "$R0" r
  ${IfNot} ${Errors}
    FileRead $R1 $InstallerInstallId
    FileClose $R1
    ${TrimNewLines} "$InstallerInstallId" $InstallerInstallId
  ${EndIf}
  ${If} $InstallerInstallId == ""
    ${GetTime} "" "L" $R2 $R3 $R4 $R5 $R6 $R7 $R8
    System::Call 'kernel32::GetTickCount() i.s'
    Pop $R9
    StrCpy $InstallerInstallId "nsis-$R4$R3$R2-$R6$R7$R8-$R9"
    ClearErrors
    FileOpen $R1 "$R0" w
    ${IfNot} ${Errors}
      FileWrite $R1 "$InstallerInstallId$\r$\n"
      FileClose $R1
    ${EndIf}
  ${EndIf}
  Pop $R9
  Pop $R8
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd
!endif

; 追加一行日志;每次独立开关句柄,保证进程在任何时机退出都不丢已写内容。
; 实测本工具链的 FileOpen a 模式写入指针停在文件头而非末尾(每次写入覆盖
; 开头,文件只剩最后一行与更早行的尾部残片),显式 FileSeek 到末尾保证真追加。
; 注意:宏内部 GetTime 会覆写 $0-$7,调用方不要以 $0-$9 寄存器作为消息内容
; 传入(FileWrite 求值时会得到时间分量),需要传运行期变量时用 $R0-$R9。
; @author logic
; @date 2026-09-25
!macro InstallerLogWrite Level Message
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  ${If} $InstallerLogPath != ""
    ClearErrors
    ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
    FileOpen $0 "$InstallerLogPath" a
    ${IfNot} ${Errors}
      FileSeek $0 0 END
      FileWrite $0 "[$3$2$1$5$6$7] ${Level} ${Message}$\r$\n"
      FileClose $0
    ${EndIf}
  ${EndIf}
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; 把整份日志直传服务端(系统自带 curl,Windows 10 1803+ 保证存在);
; 失败分支九处与成功路径(.onInstSuccess)都调用,Stage 参数取 failure/success
; 渲染进结果行,数据库据此自描述本次上报的性质。任何失败静默,绝不影响
; 安装流程。同步等待 curl 最坏 10 秒,仅在窗口已隐藏或无窗口(静默)时执行。
; --ssl-no-revoke 必须保留:schannel 的证书吊销检查是同步 OS 调用,吊销服务器
; 不可达时可阻塞约一分钟且 --max-time 无法将其中断(实测 65 秒后才以
; CRYPT_E_REVOCATION_OFFLINE 失败);跳过吊销检查仍校验证书链,遥测上报可接受。
; 复用同一张服务端表,行格式 [时间] LEVEL 消息 由服务端解析。query 身份字段与
; 错误日志通道对齐:app_version 取 INSTALLER_LOG_APP_VERSION,locale 取自
; GetUserDefaultLocaleName、pid 为安装器进程号(InstallerEnsureInstallId 采样),
; platform/arch 恒为 win32/x64(当前仅出 x64 包,arch 为构建期属性故硬编码)。
; @author logic
; @date 2026-09-29
!macro InstallerLogUpload Stage
  Push $R0
  Push $R1
  Push $R2
  StrCpy $R0 "${INSTALLER_LOG_UPLOAD_URL}"
  StrCpy $R1 "${INSTALLER_LOG_UPLOAD_KEY}"
  ${If} $InstallerLogPath != ""
  ${AndIf} $InstallerInstallId != ""
  ${AndIf} $R0 != ""
  ${AndIf} $R1 != ""
    nsExec::ExecToStack '"$SYSDIR\curl.exe" -s --ssl-no-revoke --fail --max-time 10 -o NUL -w "%{http_code}" -X POST -H "content-type: text/plain" -H "X-Desktop-Log-Key: $R1" --data-binary @"$InstallerLogPath" "$R0?install_id=$InstallerInstallId&app_version=${INSTALLER_LOG_APP_VERSION}&platform=win32&arch=x64&locale=$InstallerLocale&pid=$InstallerPid"'
    Pop $R0
    Pop $R1
    ; 必须先固化成字符串再交给 InstallerLogWrite:其内部 GetTime 会覆写 $0-$7,
    ; 若直接在结果行里引用 $0-$9 寄存器,FileWrite 求值时得到的是时间分量而非
    ; curl 结果(此前误显示 exit=<日> response=<月>)。
    ; response 字段为 HTTP 状态码(-w 输出;000 表示未能建立 HTTP 交换),
    ; exit 为 curl 退出码:0 成功,22 表示服务端返回 >=400(如纯 INFO 载荷被拒)。
    StrCpy $R2 "${Stage} upload result: exit=$R0 response=$R1"
    !insertmacro InstallerLogWrite INFO "$R2"
  ${EndIf}
  Pop $R2
  Pop $R1
  Pop $R0
!macroend
