#!/usr/bin/env python3
"""Flask application factory for the Robot RWS proxy."""

import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from flask import Flask, request, send_from_directory

from backend.config import Config
from backend.paths import resource_root
from backend.routes import auth_bp, drafts_bp, rapid_bp, robot_bp, vc_bp, vm_bp


FRONTEND_DIR = resource_root() / "frontend"


def create_app():
    app = Flask(__name__, static_folder=str(FRONTEND_DIR), static_url_path="")
    for bp in (auth_bp, robot_bp, rapid_bp, drafts_bp, vc_bp, vm_bp):
        app.register_blueprint(bp)

    @app.after_request
    def disable_static_cache(response):
        if not request.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.route("/")
    def index():
        return send_from_directory(str(FRONTEND_DIR), "index.html")

    return app


if __name__ == "__main__":
    create_app().run(host=Config.HOST, port=Config.PORT, debug=Config.DEBUG)
