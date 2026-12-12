#!/data/data/com.termux/files/usr/bin/bash
# Signs Claude Code in again inside Termux. The app runs it in a visible session ("Iniciar sesión
# en Claude", Termux RUN_COMMAND) when the voice bridge reports that the login was lost.
# The bridge restarts its Claude process after a login failure, so the next order uses the new
# login: there is nothing to restart here.
set -uo pipefail

echo "PupusPhone: inicio de sesión de Claude Code"
echo "Sigue los pasos: se abre el navegador; si pide un código, pégalo aquí."
echo
status=0
claude auth login || status=$?
echo
if [ "$status" -eq 0 ]; then
  echo "Sesión iniciada. Ya puedes volver a PupusPhone."
else
  echo "El inicio de sesión no ha terminado (código $status). Vuelve a pulsar el botón en PupusPhone."
fi
# Keeps the result on screen: Termux closes the session as soon as the script ends.
read -r -t 600 -p "Pulsa Intro para cerrar. " _ || true
exit "$status"
