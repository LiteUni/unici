{
  inputs,
  lib,
  pkgs,
  ...
}:
{
  overlays = [ inputs.js-toolchain-overlay.overlays.default ];

  languages = {
    javascript = {
      enable = true;
      package = pkgs.node-bin.lts;
      pnpm = {
        enable = true;
        package = lib.defaultTo pkgs.pnpm-bin.latest (pkgs.pnpm-bin.fromProject ./.);
      };
      lsp.enable = false;
    };
    typescript = {
      enable = true;
      lsp.enable = false;
    };
  };

  packages = with pkgs; [
    actionlint
    nixfmt
    oxfmt
    oxlint
  ];

  enterTest = ''
    node --version
    pnpm --version
    tsc --version
    oxlint --version
    oxfmt --version
    nixfmt --version
    actionlint --version
  '';
}
