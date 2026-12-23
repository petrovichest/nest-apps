import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DirectoryListing } from "@codexnest/protocol";

import { ProjectDialog } from "./ProjectDialog";

const connection = vi.hoisted(() => vi.fn());

vi.mock("../connection", () => ({ useConnection: connection }));

const root: DirectoryListing = {
  rootPath: "/home/pi",
  path: "/home/pi",
  parentPath: null,
  directories: [
    { name: ".config", path: "/home/pi/.config" },
    { name: "projects", path: "/home/pi/projects" },
  ],
};

const projects: DirectoryListing = {
  rootPath: "/home/pi",
  path: "/home/pi/projects",
  parentPath: "/home/pi",
  directories: [],
};

beforeEach(() => {
  connection.mockReset();
});

describe("ProjectDialog", () => {
  it("browses from home, toggles hidden folders, navigates breadcrumbs, and selects a folder", async () => {
    const listDirectories = vi.fn((path?: string) =>
      Promise.resolve(path === "/home/pi/projects" ? projects : root),
    );
    const createProject = vi.fn().mockResolvedValue({});
    const onClose = vi.fn();
    connection.mockReturnValue({
      api: { listDirectories, createDirectory: vi.fn(), createProject },
    });

    render(<ProjectDialog onClose={onClose} />);

    expect(await screen.findByRole("button", { name: "projects" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ".config" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Показывать скрытые"));
    expect(screen.getByRole("button", { name: ".config" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "projects" }));
    await waitFor(() => expect(listDirectories).toHaveBeenCalledWith("/home/pi/projects"));
    expect(await screen.findByRole("button", { name: "Домашняя" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "projects" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Домашняя" }));
    await waitFor(() => expect(listDirectories).toHaveBeenCalledWith("/home/pi"));
    fireEvent.click(await screen.findByRole("button", { name: "projects" }));
    await waitFor(() => expect(screen.getByLabelText("На уровень выше")).toBeEnabled());
    fireEvent.click(screen.getByLabelText("На уровень выше"));
    await waitFor(() => expect(listDirectories).toHaveBeenCalledTimes(5));
    fireEvent.click(await screen.findByRole("button", { name: "projects" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "projects" })).toBeDisabled());

    fireEvent.click(screen.getByRole("button", { name: "Выбрать эту папку" }));
    await waitFor(() => expect(createProject).toHaveBeenCalledWith({ path: "/home/pi/projects" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("creates a folder, enters it without another listing request, and waits for confirmation", async () => {
    const listDirectories = vi.fn().mockResolvedValue(root);
    const created: DirectoryListing = {
      rootPath: "/home/pi",
      path: "/home/pi/new-project",
      parentPath: "/home/pi",
      directories: [],
    };
    const createDirectory = vi.fn().mockResolvedValue(created);
    const createProject = vi.fn().mockResolvedValue({});
    connection.mockReturnValue({ api: { listDirectories, createDirectory, createProject } });

    render(<ProjectDialog onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: /Новая папка/ }));
    fireEvent.change(screen.getByLabelText("Название новой папки"), {
      target: { value: "new-project" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Создать" }));

    await waitFor(() =>
      expect(createDirectory).toHaveBeenCalledWith({
        parentPath: "/home/pi",
        name: "new-project",
      }),
    );
    expect(listDirectories).toHaveBeenCalledOnce();
    expect(createProject).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "new-project" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Выбрать эту папку" }));
    await waitFor(() =>
      expect(createProject).toHaveBeenCalledWith({ path: "/home/pi/new-project" }),
    );
  });

  it("shows loading errors and lets the user retry", async () => {
    const listDirectories = vi
      .fn()
      .mockRejectedValueOnce(new Error("Directory is not accessible"))
      .mockResolvedValueOnce(root);
    connection.mockReturnValue({
      api: { listDirectories, createDirectory: vi.fn(), createProject: vi.fn() },
    });

    render(<ProjectDialog onClose={() => undefined} />);

    expect(await screen.findByText("Directory is not accessible")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(await screen.findByRole("button", { name: "projects" })).toBeInTheDocument();
    expect(listDirectories).toHaveBeenCalledTimes(2);
  });

  it("prevents dismissal while busy and allows it after loading", async () => {
    let finishLoading!: (listing: DirectoryListing) => void;
    const listDirectories = vi.fn(
      () =>
        new Promise<DirectoryListing>((resolve) => {
          finishLoading = resolve;
        }),
    );
    const onClose = vi.fn();
    connection.mockReturnValue({
      api: { listDirectories, createDirectory: vi.fn(), createProject: vi.fn() },
    });

    render(<ProjectDialog onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Добавить проект" });
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.mouseDown(dialog.parentElement!);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => finishLoading(root));
    await screen.findByRole("button", { name: "projects" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("focuses the folder search field on open and filters directories by trimmed case-insensitive query with showHidden", async () => {
    const richRoot: DirectoryListing = {
      rootPath: "/home/pi",
      path: "/home/pi",
      parentPath: null,
      directories: [
        { name: ".SecretApp", path: "/home/pi/.SecretApp" },
        { name: "Alpha-App", path: "/home/pi/Alpha-App" },
        { name: "Beta-Tool", path: "/home/pi/Beta-Tool" },
      ],
    };
    const listDirectories = vi.fn().mockResolvedValue(richRoot);
    connection.mockReturnValue({
      api: { listDirectories, createDirectory: vi.fn(), createProject: vi.fn() },
    });

    render(<ProjectDialog onClose={() => undefined} />);

    const search = screen.getByRole("searchbox", { name: "Найти папку" });
    expect(search).toHaveFocus();
    expect(search).toHaveAttribute("autocomplete", "off");
    expect(search).toHaveAttribute("autocapitalize", "none");
    expect(search).toHaveAttribute("spellcheck", "false");

    await screen.findByRole("button", { name: "Alpha-App" });
    expect(search).toHaveFocus();

    const listId = search.getAttribute("aria-controls");
    expect(listId).toBeTruthy();
    const list = document.getElementById(listId!) as HTMLDivElement;
    expect(list).toHaveClass("project-directory-list");
    list.scrollTop = 120;

    // Case-insensitive + trimmed filtering resets scrollTop and hides non-matches.
    fireEvent.change(search, { target: { value: "  alpha " } });
    expect(list.scrollTop).toBe(0);
    expect(screen.getByRole("button", { name: "Alpha-App" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Beta-Tool" })).not.toBeInTheDocument();

    // Respects showHidden: hidden folder only appears when showHidden is enabled.
    fireEvent.change(search, { target: { value: "secret" } });
    expect(screen.getByRole("status")).toHaveTextContent("Совпадений нет");
    expect(screen.queryByText("Скрытые папки не показаны")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("Показывать скрытые"));
    expect(screen.getByRole("button", { name: ".SecretApp" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Clearing restores the full visible list.
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByRole("button", { name: ".SecretApp" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Alpha-App" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Beta-Tool" })).toBeInTheDocument();
  });

  it("opens the single matching folder on Enter, ignores Enter on multiple matches or IME, and resets search on navigation", async () => {
    const richRoot: DirectoryListing = {
      rootPath: "/home/pi",
      path: "/home/pi",
      parentPath: null,
      directories: [
        { name: "app-one", path: "/home/pi/app-one" },
        { name: "app-two", path: "/home/pi/app-two" },
      ],
    };
    const appOne: DirectoryListing = {
      rootPath: "/home/pi",
      path: "/home/pi/app-one",
      parentPath: "/home/pi",
      directories: [{ name: "sub", path: "/home/pi/app-one/sub" }],
    };
    const listDirectories = vi.fn((path?: string) =>
      Promise.resolve(path === "/home/pi/app-one" ? appOne : richRoot),
    );
    connection.mockReturnValue({
      api: { listDirectories, createDirectory: vi.fn(), createProject: vi.fn() },
    });

    render(<ProjectDialog onClose={() => undefined} />);
    await screen.findByRole("button", { name: "app-one" });
    const search = screen.getByRole("searchbox", { name: "Найти папку" });

    // Multiple matches: Enter does not navigate.
    fireEvent.change(search, { target: { value: "app" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(listDirectories).toHaveBeenCalledTimes(1);

    // Single match during IME composition: Enter does not navigate.
    fireEvent.change(search, { target: { value: "one" } });
    const composingEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEnter, "isComposing", { value: true });
    search.dispatchEvent(composingEnter);
    expect(listDirectories).toHaveBeenCalledTimes(1);

    // Single match without IME: Enter opens the directory and resets search + scroll.
    const list = document.getElementById(search.getAttribute("aria-controls")!) as HTMLDivElement;
    list.scrollTop = 80;
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(listDirectories).toHaveBeenCalledWith("/home/pi/app-one"));
    await screen.findByRole("button", { name: "sub" });
    expect(search).toHaveValue("");
    expect(list.scrollTop).toBe(0);
    expect(search).toHaveFocus();

    // Navigating via breadcrumb resets search.
    fireEvent.change(search, { target: { value: "sub" } });
    fireEvent.click(screen.getByRole("button", { name: "Домашняя" }));
    await waitFor(() => expect(listDirectories).toHaveBeenCalledWith("/home/pi"));
    await screen.findByRole("button", { name: "app-two" });
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();

    // Navigating via Up resets search.
    fireEvent.click(screen.getByRole("button", { name: "app-one" }));
    await screen.findByRole("button", { name: "sub" });
    fireEvent.change(search, { target: { value: "sub" } });
    fireEvent.click(screen.getByLabelText("На уровень выше"));
    await waitFor(() => expect(listDirectories).toHaveBeenCalledTimes(5));
    await screen.findByRole("button", { name: "app-one" });
    expect(search).toHaveValue("");
    expect(search).toHaveFocus();
  });

  it("preserves focus in the New Folder form, returns focus to search on cancel, and resets search after creating a folder", async () => {
    const listDirectories = vi.fn().mockResolvedValue(root);
    const created: DirectoryListing = {
      rootPath: "/home/pi",
      path: "/home/pi/fresh",
      parentPath: "/home/pi",
      directories: [],
    };
    const createDirectory = vi.fn().mockResolvedValue(created);
    connection.mockReturnValue({
      api: { listDirectories, createDirectory, createProject: vi.fn() },
    });

    render(<ProjectDialog onClose={() => undefined} />);
    await screen.findByRole("button", { name: "projects" });
    const search = screen.getByRole("searchbox", { name: "Найти папку" });
    fireEvent.change(search, { target: { value: "proj" } });

    // Opening New Folder focuses its input without search stealing focus.
    fireEvent.click(screen.getByRole("button", { name: /Новая папка/ }));
    const nameInput = screen.getByLabelText("Название новой папки");
    expect(nameInput).toHaveFocus();

    // Cancelling New Folder returns focus to the search input.
    fireEvent.click(screen.getAllByRole("button", { name: "Отмена" })[0]!);
    expect(search).toHaveFocus();
    expect(search).toHaveValue("proj");

    // Creating a folder resets search and returns focus to search.
    fireEvent.click(screen.getByRole("button", { name: /Новая папка/ }));
    const reopenedNameInput = screen.getByLabelText("Название новой папки");
    expect(reopenedNameInput).toHaveFocus();
    fireEvent.change(reopenedNameInput, { target: { value: "fresh" } });
    fireEvent.click(screen.getByRole("button", { name: "Создать" }));

    await waitFor(() =>
      expect(createDirectory).toHaveBeenCalledWith({ parentPath: "/home/pi", name: "fresh" }),
    );
    await waitFor(() => expect(search).toHaveValue(""));
    expect(search).toHaveFocus();
  });
});
