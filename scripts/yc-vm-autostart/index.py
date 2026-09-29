"""Сторож ВМ KIR/Остатка/Румашинок: если ВМ выключена — включает.

Запускается таймером раз в 5 минут. Работает только для ВМ с меткой autostart=true:
чтобы остановить машину намеренно, сначала снимите метку.
"""
import json
import os
import urllib.request

API = "https://compute.api.cloud.yandex.net/compute/v1/instances/"


def call(method, url, token):
    req = urllib.request.Request(url, method=method, headers={"Authorization": f"Bearer {token}"})
    if method == "POST":
        req.data = b"{}"
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)


def handler(event, context):
    token = context.token["access_token"]
    vm_id = os.environ["INSTANCE_ID"]
    vm = call("GET", API + vm_id, token)
    status = vm.get("status")
    label = vm.get("labels", {}).get("autostart")
    result = {"instance": vm_id, "status": status, "autostart": label, "action": "none"}
    if label == "true" and status == "STOPPED":
        op = call("POST", API + vm_id + ":start", token)
        result["action"] = "start"
        result["operation"] = op.get("id")
    print(json.dumps(result))
    return result
