#!/usr/bin/env python3
"""Flask application factory for the Robot RWS proxy."""

import sys
from pathlib import Path

# Allow running `python backend/app.py` directly.
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from flask import Flask, request, send_from_directory

from backend.config import Config
from backend.routes import auth_bp, system_bp, files_bp, rapid_bp, drafts_bp


def create_app():
    app = Flask(__name__, static_folder="../frontend", static_url_path="")

    app.register_blueprint(auth_bp)
    app.register_blueprint(system_bp)
    app.register_blueprint(files_bp)
    app.register_blueprint(rapid_bp)
    app.register_blueprint(drafts_bp)

    @app.after_request
    def disable_static_cache(response):
        if not request.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.route("/")
    def index():
        return send_from_directory("../frontend", "index.html")

    return app


if __name__ == "__main__":
    app = create_app()
    app.run(host=Config.HOST, port=Config.PORT, debug=Config.DEBUG)
