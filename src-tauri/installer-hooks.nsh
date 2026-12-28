!define SIGN_IN_KEY "Software\Classes\org.siloserver.silo"
!define SIGN_IN_COMMAND '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

Function WaitForExe
	${For} $0 1 120
		ClearErrors
		FileOpen $1 $2 a
		${IfNot} ${Errors}
			FileClose $1
			${ExitFor}
		${EndIf}
		Sleep 250
	${Next}
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
	${If} $UpdateMode = 1
		StrCpy $2 "$INSTDIR\${MAINBINARYNAME}.exe"
		Call WaitForExe
	${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
	WriteRegStr HKCU "${SIGN_IN_KEY}" "URL Protocol" ""
	WriteRegStr HKCU "${SIGN_IN_KEY}\shell\open\command" "" '${SIGN_IN_COMMAND}'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
	ReadRegStr $0 HKCU "${SIGN_IN_KEY}\shell\open\command" ""
	StrCmp $0 '${SIGN_IN_COMMAND}' 0 +2
	DeleteRegKey HKCU "${SIGN_IN_KEY}"
!macroend
