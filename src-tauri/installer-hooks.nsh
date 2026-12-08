!define SIGN_IN_KEY "Software\Classes\org.siloserver.silo"
!define SIGN_IN_COMMAND '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

!macro NSIS_HOOK_POSTINSTALL
	WriteRegStr HKCU "${SIGN_IN_KEY}" "URL Protocol" ""
	WriteRegStr HKCU "${SIGN_IN_KEY}\shell\open\command" "" '${SIGN_IN_COMMAND}'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
	ReadRegStr $0 HKCU "${SIGN_IN_KEY}\shell\open\command" ""
	StrCmp $0 '${SIGN_IN_COMMAND}' 0 +2
	DeleteRegKey HKCU "${SIGN_IN_KEY}"
!macroend
