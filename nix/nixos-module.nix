{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.unici;
  spindleCfg = cfg.spindle;
  environmentVars = {
    UNICI_PUBLIC_BASE_URL = cfg.publicUrl;
    UNICI_HOST = cfg.listenHost;
    UNICI_PORT = toString cfg.listenPort;
    UNICI_SPINDLE_ENABLED = lib.boolToString spindleCfg.enable;
    UNICI_SPINDLE_ADMISSION = spindleCfg.admission;
  }
  // lib.optionalAttrs (cfg.databasePath != null) {
    UNICI_DB_KIND = "sqlite";
    UNICI_SQLITE_PATH = cfg.databasePath;
  }
  // lib.optionalAttrs (cfg.allowedOwners != [ ]) {
    UNICI_ALLOWED_OWNERS = lib.concatStringsSep "," cfg.allowedOwners;
  }
  // lib.optionalAttrs (spindleCfg.hostname != null) {
    UNICI_SPINDLE_HOSTNAME = spindleCfg.hostname;
  }
  // lib.optionalAttrs (spindleCfg.did != null) {
    UNICI_SPINDLE_DID = spindleCfg.did;
  }
  // lib.optionalAttrs (spindleCfg.allowedDids != [ ]) {
    UNICI_SPINDLE_ALLOWED_DIDS = lib.concatStringsSep "," spindleCfg.allowedDids;
  }
  // lib.optionalAttrs (spindleCfg.adminDids != [ ]) {
    UNICI_SPINDLE_ADMIN_DIDS = lib.concatStringsSep "," spindleCfg.adminDids;
  }
  // lib.optionalAttrs (spindleCfg.jetstreamUrl != null) {
    UNICI_JETSTREAM_URL = spindleCfg.jetstreamUrl;
  }
  // lib.optionalAttrs (spindleCfg.plcDirectoryUrl != null) {
    UNICI_PLC_DIRECTORY_URL = spindleCfg.plcDirectoryUrl;
  };
  stateDirName = lib.removePrefix "/var/lib/" cfg.stateDir;
  usesVarLibStateDir = lib.hasPrefix "/var/lib/" cfg.stateDir;
in
{
  options.services.unici = {
    enable = lib.mkEnableOption "unici serverless-first Nix Meta-CI server";

    package = lib.mkPackageOption pkgs "unici" { };

    listenHost = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "Address for the unici HTTP server to bind.";
    };

    listenPort = lib.mkOption {
      type = lib.types.port;
      default = 8787;
      description = "TCP port for the unici HTTP server.";
    };

    publicUrl = lib.mkOption {
      type = lib.types.str;
      example = "https://ci.example.com";
      description = "Public base URL used for OIDC audience validation and status links.";
    };

    allowedOwners = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "GitHub repository owners allowed to auto-register projects via OIDC or webhooks.";
    };

    databasePath = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = "/var/lib/unici/unici.db";
      description = "Path to the local SQLite database file. Set to null when configuring LIBSQL_URL via environmentFile.";
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "Optional EnvironmentFile supplying secrets such as webhook keys, claim secrets, GitHub App credentials, or LIBSQL_AUTH_TOKEN.";
    };

    stateDir = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/unici";
      description = "Directory holding unici mutable state.";
    };

    spindle = {
      enable = lib.mkEnableOption "Tangled Spindle XRPC facade";

      hostname = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "ci.example.com";
        description = "Hostname used to serve the did:web identity document.";
      };

      did = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "did:web:ci.example.com";
        description = "Optional explicit Spindle DID override (defaults to did:web:<hostname>).";
      };

      admission = lib.mkOption {
        type = lib.types.enum [
          "open"
          "allowlist"
          "closed"
        ];
        default = "allowlist";
        description = "Admission policy for Spindle repository declarations and triggers.";
      };

      allowedDids = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "DIDs permitted when admission is set to allowlist.";
      };

      adminDids = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "DIDs granted Spindle admin permissions across repositories.";
      };

      jetstreamUrl = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional Jetstream WebSocket endpoint override.";
      };

      plcDirectoryUrl = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional PLC directory base URL override.";
      };
    };

    user = lib.mkOption {
      type = lib.types.str;
      default = "unici";
      description = "System user under which unici runs.";
    };

    group = lib.mkOption {
      type = lib.types.str;
      default = "unici";
      description = "System group under which unici runs.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = !spindleCfg.enable || spindleCfg.hostname != null;
        message = "services.unici.spindle.hostname must be set when services.unici.spindle.enable is true.";
      }
    ];

    users.groups = lib.mkIf (cfg.group == "unici") {
      unici = { };
    };

    users.users = lib.mkIf (cfg.user == "unici") {
      unici = {
        isSystemUser = true;
        group = cfg.group;
        home = cfg.stateDir;
      };
    };

    systemd.services.unici = {
      description = "unici Nix Meta-CI Server";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      environment = environmentVars;
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = cfg.group;
        WorkingDirectory = cfg.stateDir;
        ExecStartPre = "${lib.getExe cfg.package} migrate";
        ExecStart = "${lib.getExe cfg.package} serve";
        Restart = "on-failure";
        RestartSec = "5s";
        EnvironmentFile = lib.mkIf (cfg.environmentFile != null) cfg.environmentFile;
        StateDirectory = lib.mkIf usesVarLibStateDir stateDirName;
        ReadWritePaths = lib.mkIf (!usesVarLibStateDir) [ cfg.stateDir ];
        UMask = "0077";
        NoNewPrivileges = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        ProtectClock = true;
        ProtectHostname = true;
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        LockPersonality = true;
        CapabilityBoundingSet = "";
        AmbientCapabilities = "";
        # Node/V8 JIT compilation requires writable executable mappings
        MemoryDenyWriteExecute = false;
      };
    };
  };
}
